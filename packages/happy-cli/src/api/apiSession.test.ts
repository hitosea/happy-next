import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import axios from 'axios';
import { ApiSessionClient } from './apiSession';
import { openSubsessionSummary } from '@/cli/subsession';
import type { MessageQueueItemHooks } from '@/utils/MessageQueue2';
import * as trimToolUseResultModule from './trimToolUseResult';
import * as toolOutputStoreModule from '../modules/common/toolOutputStore';
import * as encryptionModule from './encryption';
import * as toolImageStoreModule from '../modules/common/toolImageStore';

// Use vi.hoisted to ensure mock function is available when vi.mock factory runs
const { mockIo } = vi.hoisted(() => ({
    mockIo: vi.fn()
}));

vi.mock('socket.io-client', () => ({
    io: mockIo
}));

describe('ApiSessionClient connection handling', () => {
    let mockSocket: any;
    let consoleSpy: any;
    let mockSession: any;

    beforeEach(() => {
        consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

        // Mock socket.io client
        mockSocket = {
            connect: vi.fn(),
            on: vi.fn(),
            off: vi.fn(),
            disconnect: vi.fn()
        };

        mockIo.mockReturnValue(mockSocket);

        // Create a proper mock session with metadata
        mockSession = {
            id: 'test-session-id',
            seq: 0,
            metadata: {
                path: '/tmp',
                host: 'localhost',
                homeDir: '/home/user',
                happyHomeDir: '/home/user/.happy-next',
                happyLibDir: '/home/user/.happy/lib',
                happyToolsDir: '/home/user/.happy/tools'
            },
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            encryptionKey: new Uint8Array(32),
            encryptionVariant: 'legacy' as const
        };
    });

    it('should handle socket connection failure gracefully', async () => {
        // Should not throw during client creation
        // Note: socket is created with autoConnect: false, so connection happens later
        expect(() => {
            new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32));
        }).not.toThrow();
    });

    it('should emit correct events on socket connection', () => {
        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32));

        // Should have set up event listeners
        expect(mockSocket.on).toHaveBeenCalledWith('connect', expect.any(Function));
        expect(mockSocket.on).toHaveBeenCalledWith('disconnect', expect.any(Function));
        expect(mockSocket.on).toHaveBeenCalledWith('error', expect.any(Function));
    });

    it('should advertise supportsMessageReceipt capability in socket auth', () => {
        new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32));

        expect(mockIo).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({
                auth: expect.objectContaining({
                    clientType: 'session-scoped',
                    sessionId: 'test-session-id',
                    supportsMessageReceipt: true,
                }),
            }),
        );
    });

    afterEach(() => {
        consoleSpy.mockRestore();
        vi.restoreAllMocks();
    });
});

describe('ApiSessionClient v3 outbox', () => {
    let mockSocket: any;
    let consoleSpy: any;
    let mockSession: any;

    beforeEach(() => {
        consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

        mockSocket = {
            connect: vi.fn(),
            on: vi.fn(),
            off: vi.fn(),
            close: vi.fn(),
            disconnect: vi.fn(),
            emit: vi.fn(),
            connected: true
        };

        mockIo.mockReturnValue(mockSocket);

        mockSession = {
            id: 'test-session-id',
            seq: 0,
            metadata: {
                path: '/tmp',
                host: 'localhost',
                homeDir: '/home/user',
                happyHomeDir: '/home/user/.happy-next',
                happyLibDir: '/home/user/.happy/lib',
                happyToolsDir: '/home/user/.happy/tools'
            },
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            encryptionKey: new Uint8Array(32),
            encryptionVariant: 'legacy' as const
        };
    });

    afterEach(() => {
        consoleSpy.mockRestore();
        vi.restoreAllMocks();
    });

    it('should initialize sendSync in the constructor', () => {
        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32));

        // The sendSync field should exist (it's private, but we can verify
        // indirectly by ensuring close() doesn't throw)
        expect(() => client.close()).not.toThrow();
    });

    it('registers image-bearing tool calls before sending them to the app', () => {
        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32));
        const register = vi.spyOn(toolImageStoreModule, 'registerToolImageForCall').mockImplementation(() => {});
        const enqueue = vi.spyOn(client as any, 'enqueueMessage').mockImplementation(() => {});
        const body = { type: 'tool-call' as const, callId: 'image-call', name: 'view_image', input: { path: '/outside/image.png' }, id: 'message-1' };
        client.sendAgentMessage('codex', body);
        expect(register).toHaveBeenCalledWith('test-session-id', '/tmp', 'view_image', 'image-call', body.input);
        expect(register.mock.invocationCallOrder[0]).toBeLessThan(enqueue.mock.invocationCallOrder[0]);
        client.sendAgentMessage('codex', { type: 'tool-result', callId: 'image-call', output: {}, id: 'result-1' });
        expect(register).toHaveBeenCalledTimes(1);
        client.close();
    });

    it('trims an ACP agent\'s Edit and Write inputs as Claude\'s are', () => {
        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32));
        vi.spyOn(toolImageStoreModule, 'registerToolImageForCall').mockImplementation(() => {});
        const trim = vi.spyOn(trimToolUseResultModule, 'trimToolUseInput').mockImplementation((block) => ({ ...block, input: { file_path: block.input.file_path, _trimmed: true } }));
        const enqueue = vi.spyOn(client as any, 'enqueueMessage').mockImplementation(() => {});
        const input = { file_path: '/tmp/a.ts', old_string: 'a', new_string: 'b' };
        client.sendAgentMessage('antigravity', { type: 'tool-call', callId: 'edit-1', name: 'Edit', input, id: 'message-1' });
        expect(trim).toHaveBeenCalledWith({ type: 'tool_use', id: 'edit-1', name: 'Edit', input }, 'test-session-id');
        expect((enqueue.mock.calls[0][0] as any).content.data.input).toEqual({ file_path: '/tmp/a.ts', _trimmed: true });
        client.sendAgentMessage('antigravity', { type: 'tool-call', callId: 'read-1', name: 'Read', input: { file_path: '/tmp/a.ts' }, id: 'message-2' });
        expect(trim).toHaveBeenCalledTimes(1);
        client.close();
    });

    it('suppresses redundant ACP permission-request after a sent tool-call and trims Edit tool-result diffs', () => {
        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32));
        vi.spyOn(toolImageStoreModule, 'registerToolImageForCall').mockImplementation(() => {});
        const trimInput = vi.spyOn(trimToolUseResultModule, 'trimToolUseInput').mockImplementation((block) => ({
            ...block,
            input: { file_path: block.input.file_path, _trimmed: true, callId: block.id, additions: 1, deletions: 1 },
        }));
        const enqueue = vi.spyOn(client as any, 'enqueueMessage').mockImplementation(() => {});

        const rawEditInput = { file_path: '/tmp/a.ts', old_string: 'old', new_string: 'new' };
        client.sendAgentMessage('antigravity', { type: 'tool-call', callId: 'edit-1', name: 'Edit', input: rawEditInput, id: 'msg-1' });
        // Redundant permission-request with same ID should be suppressed without re-trimming
        client.sendAgentMessage('antigravity', {
            type: 'permission-request',
            permissionId: 'edit-1',
            toolName: 'Edit',
            description: 'Edit',
            options: {
                input: rawEditInput,
                toolCall: { content: [{ type: 'diff', path: '/tmp/a.ts', oldText: 'old', newText: 'new' }] },
            },
        });
        // ACP edit tool-result carries full-file oldText/newText diff blocks; should be stripped
        client.sendAgentMessage('antigravity', {
            type: 'tool-result',
            callId: 'edit-1',
            output: [{ type: 'diff', path: '/tmp/a.ts', oldText: 'whole old file', newText: 'whole new file' }],
            id: 'msg-2',
        });

        expect(trimInput).toHaveBeenCalledTimes(1);
        expect(enqueue).toHaveBeenCalledTimes(2);
        expect((enqueue.mock.calls[0][0] as any).content.data).toMatchObject({
            type: 'tool-call',
            callId: 'edit-1',
            input: { file_path: '/tmp/a.ts', _trimmed: true, callId: 'edit-1', additions: 1, deletions: 1 },
        });
        expect((enqueue.mock.calls[1][0] as any).content.data).toMatchObject({
            type: 'tool-result',
            callId: 'edit-1',
            output: {},
        });
        client.close();
    });

    it('trims standalone ACP Edit permission-request when it arrives before tool-call', () => {
        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32));
        vi.spyOn(toolImageStoreModule, 'registerToolImageForCall').mockImplementation(() => {});
        vi.spyOn(trimToolUseResultModule, 'trimEditPermissionOptions').mockReturnValue({
            permissionId: 'edit-2',
            input: { file_path: '/tmp/b.ts', _trimmed: true, callId: 'edit-2', additions: 1, deletions: 0 },
        });
        const enqueue = vi.spyOn(client as any, 'enqueueMessage').mockImplementation(() => {});

        client.sendAgentMessage('antigravity', {
            type: 'permission-request',
            permissionId: 'edit-2',
            toolName: 'Edit',
            description: 'Edit',
            options: {
                permissionId: 'edit-2',
                input: { file_path: '/tmp/b.ts', old_string: '', new_string: 'x' },
                toolCall: { rawInput: { Path: '/tmp/b.ts', Target: '', Replacement: 'x' } },
            },
        });

        expect(enqueue).toHaveBeenCalledTimes(1);
        expect((enqueue.mock.calls[0][0] as any).content.data.options).toEqual({
            permissionId: 'edit-2',
            input: { file_path: '/tmp/b.ts', _trimmed: true, callId: 'edit-2', additions: 1, deletions: 0 },
        });
        client.close();
    });

    it('registers every Claude tool call, including subagents', () => {
        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32));
        const register = vi.spyOn(toolImageStoreModule, 'registerToolImageForCall').mockImplementation(() => {});
        client.sendClaudeSessionMessage({
            type: 'assistant',
            uuid: 'uuid-1',
            isSidechain: true,
            message: {
                role: 'assistant',
                content: [
                    { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: '/tmp/photo.png' } },
                    { type: 'tool_use', id: 'edit-1', name: 'Edit', input: { file_path: '/tmp/photo.png' } },
                ],
            },
        } as any);
        expect(register).toHaveBeenCalledWith('test-session-id', '/tmp', 'Read', 'read-1', { file_path: '/tmp/photo.png' });
        expect(register).toHaveBeenCalledTimes(2);
        client.close();
    });

    it('should NOT emit via socket when sending a Claude session message (v3 outbox only)', () => {
        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32));

        const body = {
            type: 'assistant' as const,
            message: {
                content: [{ type: 'text', text: 'Hello' }],
                role: 'assistant' as const
            }
        };

        client.sendClaudeSessionMessage(body as any);

        // Socket emit should NOT be called — messages now go through v3 HTTP outbox only
        expect(mockSocket.emit).not.toHaveBeenCalledWith('message', expect.anything());
    });

    it('should NOT emit via socket when sending an agent message (v3 outbox only)', () => {
        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32));

        client.sendAgentMessage('gemini', { type: 'message', message: 'Hello from Gemini' });

        // Socket emit should NOT be called — messages now go through v3 HTTP outbox only
        expect(mockSocket.emit).not.toHaveBeenCalledWith('message', expect.anything());
    });

    it('should NOT emit via socket when sending a codex message (v3 outbox only)', () => {
        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32));

        client.sendCodexMessage({ type: 'message', text: 'Hello from Codex' });

        // Socket emit should NOT be called — messages now go through v3 HTTP outbox only
        expect(mockSocket.emit).not.toHaveBeenCalledWith('message', expect.anything());
    });

    it('marks the records the minimap draws with a landmark', () => {
        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32));

        client.sendClaudeSessionMessage({ type: 'user', uuid: 'p', message: { role: 'user', content: 'hello' } } as any);
        client.sendClaudeSessionMessage({
            type: 'assistant', uuid: 'q', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input: {} }] },
        } as any);
        client.sendClaudeSessionMessage({
            type: 'user', uuid: 'a', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'q1', content: 'ok' }] },
        } as any);
        client.sendClaudeSessionMessage({
            type: 'assistant', uuid: 'b', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: {} }] },
        } as any);
        client.sendAgentMessage('gemini', { type: 'tool-call', callId: 'p1', name: 'mcp__happy__preview_html', input: {}, id: 'p1' });
        client.sendAgentMessage('gemini', { type: 'tool-result', callId: 'p1', output: '', id: 'p1r' });

        expect((client as any).pendingOutbox.map((message: any) => message.landmark))
            .toEqual(['prompt', 'question', 'question-answer', null, 'preview', 'preview-answer']);
        client.close();
    });

    it('should use snake_case tool_use_result payloads when trimming Claude tool results', () => {
        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32)) as any;
        const trimSpy = vi.spyOn(trimToolUseResultModule, 'trimToolUseResult').mockReturnValue({
            _outputTrimmed: true,
            _callId: 'toolu_read_1',
            _toolResultKind: 'text',
        });

        client.buildMessageContent({
            type: 'assistant',
            uuid: 'assistant-1',
            message: {
                role: 'assistant',
                content: [{
                    type: 'tool_use',
                    id: 'toolu_read_1',
                    name: 'Read',
                    input: {
                        file_path: '/tmp/demo.ts',
                    },
                }],
            },
        });

        const toolUseResult = {
            type: 'text',
            file: {
                filePath: '/tmp/demo.ts',
                content: 'export const demo = 1;\n',
                numLines: 1,
                startLine: 1,
                totalLines: 1,
            },
        };

        const messageContent = client.buildMessageContent({
            type: 'user',
            uuid: 'user-1',
            message: {
                role: 'user',
                content: [{
                    type: 'tool_result',
                    tool_use_id: 'toolu_read_1',
                    content: 'demo',
                }],
            },
            tool_use_result: toolUseResult,
        });

        expect(trimSpy).toHaveBeenCalledWith(
            'Read',
            toolUseResult,
            'test-session-id',
            'toolu_read_1'
        );
        expect(messageContent).toMatchObject({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    toolUseResult: {
                        _outputTrimmed: true,
                        _callId: 'toolu_read_1',
                        _toolResultKind: 'text',
                    },
                },
            },
        });

        trimSpy.mockRestore();
    });

    it('should preserve trimmed WebSearch results from snake_case tool_use_result payloads', () => {
        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32)) as any;
        const saveSpy = vi.spyOn(toolOutputStoreModule, 'saveToolOutputRecord').mockImplementation(() => {});

        client.buildMessageContent({
            type: 'assistant',
            uuid: 'assistant-web-1',
            message: {
                role: 'assistant',
                content: [{
                    type: 'tool_use',
                    id: 'toolu_web_1',
                    name: 'WebSearch',
                    input: {
                        query: 'Claude Code CLI tool 2026',
                    },
                }],
            },
        });

        const messageContent = client.buildMessageContent({
            type: 'user',
            uuid: 'user-web-1',
            message: {
                role: 'user',
                content: [{
                    type: 'tool_result',
                    tool_use_id: 'toolu_web_1',
                    content: 'large raw result',
                }],
            },
            tool_use_result: {
                query: 'Claude Code CLI tool 2026',
                results: [
                    { title: 'Claude Code', url: 'https://example.com/claude-code' },
                ],
            },
        });

        expect(messageContent).toMatchObject({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    toolUseResult: {
                        query: 'Claude Code CLI tool 2026',
                        _outputTrimmed: true,
                        _callId: 'toolu_web_1',
                        _toolResultKind: 'structured',
                    },
                },
            },
        });

        saveSpy.mockRestore();
    });
});

describe('ApiSessionClient message receipt', () => {
    let mockSocket: any;
    let mockSession: any;

    beforeEach(() => {
        mockSocket = {
            connect: vi.fn(),
            on: vi.fn(),
            off: vi.fn(),
            close: vi.fn(),
            disconnect: vi.fn(),
            emit: vi.fn(),
            connected: true
        };

        mockIo.mockReturnValue(mockSocket);

        mockSession = {
            id: 'test-session-id',
            seq: 0,
            metadata: {
                path: '/tmp',
                host: 'localhost',
                homeDir: '/home/user',
                happyHomeDir: '/home/user/.happy-next',
                happyLibDir: '/home/user/.happy/lib',
                happyToolsDir: '/home/user/.happy/tools'
            },
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            encryptionKey: new Uint8Array(32),
            encryptionVariant: 'legacy' as const
        };
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    function getUpdateHandler() {
        const call = mockSocket.on.mock.calls.find((args: any[]) => args[0] === 'update');
        if (!call) {
            throw new Error('update handler not registered');
        }
        return call[1];
    }

    it('emits message-receipt ok=true when app-originated user message is accepted', () => {
        new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32));

        vi.spyOn(encryptionModule, 'decodeBase64').mockReturnValue(new Uint8Array([1, 2, 3]));
        vi.spyOn(encryptionModule, 'decrypt').mockReturnValue({
            role: 'user',
            content: { type: 'text', text: 'hello' },
            meta: { sentFrom: 'web' }
        } as any);

        const updateHandler = getUpdateHandler();
        updateHandler({
            body: {
                t: 'new-message',
                sid: 'test-session-id',
                message: {
                    id: 'msg-1',
                    localId: 'local-1',
                    content: { t: 'encrypted', c: 'abc' }
                }
            }
        });

        expect(mockSocket.emit).toHaveBeenCalledWith('message-receipt', {
            sid: 'test-session-id',
            messageId: 'msg-1',
            localId: 'local-1',
            ok: true
        });
    });

    it('emits message-receipt ok=false with original error on decrypt/parse failure', () => {
        new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32));

        vi.spyOn(encryptionModule, 'decodeBase64').mockReturnValue(new Uint8Array([1, 2, 3]));
        vi.spyOn(encryptionModule, 'decrypt').mockImplementation(() => {
            throw new Error('decrypt failed: invalid payload');
        });

        const updateHandler = getUpdateHandler();
        updateHandler({
            body: {
                t: 'new-message',
                sid: 'test-session-id',
                message: {
                    id: 'msg-1',
                    localId: 'local-1',
                    content: { t: 'encrypted', c: 'abc' }
                }
            }
        });

        expect(mockSocket.emit).toHaveBeenCalledWith('message-receipt', {
            sid: 'test-session-id',
            messageId: 'msg-1',
            localId: 'local-1',
            ok: false,
            error: 'decrypt failed: invalid payload'
        });
    });
    it('flags the post-compaction summary so the app can keep it off the minimap', () => {
        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32)) as any;
        const titleSpy = vi.spyOn(client, 'maybeSetInitialTitleFromUserText');

        const messageContent = client.buildMessageContent({
            type: 'user',
            uuid: 'user-compact-1',
            isCompactSummary: true,
            message: {
                role: 'user',
                content: 'This session is being continued from a previous conversation that ran out of context.',
            },
        });

        expect(messageContent).toMatchObject({
            role: 'user',
            content: {
                type: 'text',
                text: 'This session is being continued from a previous conversation that ran out of context.',
            },
            meta: {
                sentFrom: 'cli',
                isCompactSummary: true,
            },
        });
        // The summary is not user input, so it must not become the session title.
        expect(titleSpy).not.toHaveBeenCalled();
        titleSpy.mockRestore();
    });

    it('leaves ordinary user prompts unflagged', () => {
        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32)) as any;
        const titleSpy = vi.spyOn(client, 'maybeSetInitialTitleFromUserText');

        const messageContent = client.buildMessageContent({
            type: 'user',
            uuid: 'user-plain-1',
            message: { role: 'user', content: 'hello there' },
        });

        expect(messageContent).toMatchObject({
            role: 'user',
            content: { type: 'text', text: 'hello there' },
            meta: { sentFrom: 'cli' },
        });
        expect(messageContent.meta.isCompactSummary).toBeUndefined();
        expect(titleSpy).toHaveBeenCalledWith('hello there');
        titleSpy.mockRestore();
    });

    it('flags a compaction summary delivered as text blocks', () => {
        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32)) as any;

        const messageContent = client.buildMessageContent({
            type: 'user',
            uuid: 'user-compact-2',
            isCompactSummary: true,
            message: {
                role: 'user',
                content: [{ type: 'text', text: 'continued from a previous conversation' }],
            },
        });

        expect(messageContent).toMatchObject({
            role: 'user',
            content: { type: 'text', text: 'continued from a previous conversation' },
            meta: { sentFrom: 'cli', isCompactSummary: true },
        });
    });

    it('keeps a turn\'s thinking off the wire when the app asked for it, and only that turn', () => {
        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32)) as any;
        client.onUserMessage(() => {});
        const pushOutbox = vi.spyOn(client, 'pushOutbox');
        vi.spyOn(encryptionModule, 'decodeBase64').mockReturnValue(new Uint8Array([1, 2, 3]));
        vi.spyOn(encryptionModule, 'decrypt').mockReturnValue({
            role: 'user',
            content: { type: 'text', text: 'hello' },
            meta: { sentFrom: 'ios', suppressThinking: true },
        } as any);

        getUpdateHandler()({
            body: {
                t: 'new-message',
                sid: 'test-session-id',
                message: { id: 'msg-1', localId: 'local-1', content: { t: 'encrypted', c: 'abc' } },
            },
        });

        client.sendAgentMessage('gemini', { type: 'thinking', text: 'hmm' });
        expect(pushOutbox).not.toHaveBeenCalled();

        client.sendAgentMessage('gemini', { type: 'tool-call', callId: 'c1', name: 'Bash', input: {}, id: 't1' });
        expect(pushOutbox).toHaveBeenCalledTimes(1);

        // The next turn nobody asked about starts from the default: upload
        client.endTurn();
        client.sendAgentMessage('gemini', { type: 'thinking', text: 'next' });
        expect(pushOutbox).toHaveBeenCalledTimes(2);
    });

    it('uploads thinking when the message says nothing about it', () => {
        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32)) as any;
        client.onUserMessage(() => {});
        const pushOutbox = vi.spyOn(client, 'pushOutbox');
        vi.spyOn(encryptionModule, 'decodeBase64').mockReturnValue(new Uint8Array([1, 2, 3]));
        vi.spyOn(encryptionModule, 'decrypt').mockReturnValue({
            role: 'user',
            content: { type: 'text', text: 'hello' },
            meta: { sentFrom: 'web' },
        } as any);

        getUpdateHandler()({
            body: {
                t: 'new-message',
                sid: 'test-session-id',
                message: { id: 'msg-1', localId: 'local-1', content: { t: 'encrypted', c: 'abc' } },
            },
        });

        client.sendAgentMessage('gemini', { type: 'thinking', text: 'hmm' });
        expect(pushOutbox).toHaveBeenCalledTimes(1);
    });

    it('lets a steer change the thinking policy mid-turn', async () => {
        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32)) as any;
        client.onPendingSteer(async () => ({ accepted: true }));
        const pushOutbox = vi.spyOn(client, 'pushOutbox');
        vi.spyOn(encryptionModule, 'decodeBase64').mockReturnValue(new Uint8Array([1, 2, 3]));
        vi.spyOn(encryptionModule, 'decrypt').mockReturnValue({
            role: 'user',
            content: { type: 'text', text: 'wait' },
            meta: { sentFrom: 'ios', suppressThinking: true },
        } as any);

        const steerHandler = mockSocket.on.mock.calls.find((args: any[]) => args[0] === 'pending-steer')![1];
        const ack = vi.fn();
        await steerHandler({ sid: 'test-session-id', pendingId: 'p1', localId: 'l1', content: 'abc' }, ack);

        client.sendAgentMessage('gemini', { type: 'thinking', text: 'hmm' });
        expect(ack).toHaveBeenCalledWith({ accepted: true });
        expect(pushOutbox).not.toHaveBeenCalled();
    });
});

describe('ApiSessionClient keepAlive', () => {
    let aliveEmit: ReturnType<typeof vi.fn>;
    let client: ApiSessionClient;
    let releaseOutbox: () => void;
    let pushOutbox: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        aliveEmit = vi.fn();
        mockIo.mockReturnValue({
            connect: vi.fn(), on: vi.fn(), off: vi.fn(), close: vi.fn(), disconnect: vi.fn(), emit: vi.fn(),
            connected: true,
            volatile: { emit: aliveEmit },
        });
        client = new ApiSessionClient('fake-token', {
            id: 'test-session-id',
            seq: 0,
            metadata: { path: '/tmp', host: 'localhost', homeDir: '/home/user', happyHomeDir: '/home/user/.happy-next', happyLibDir: '/home/user/.happy/lib', happyToolsDir: '/home/user/.happy/tools' },
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            encryptionKey: new Uint8Array(32),
            encryptionVariant: 'legacy',
        } as any, async () => new Uint8Array(32));
        vi.spyOn((client as any).sendSync, 'invalidateAndAwait').mockImplementation(
            () => new Promise<void>((resolve) => { releaseOutbox = resolve; }),
        );
        pushOutbox = vi.spyOn(client as any, 'pushOutbox').mockImplementation(() => {});
        // A turn's end pulls the orchestrator callbacks owed
        vi.spyOn(axios, 'post').mockResolvedValue({ data: { ok: true, data: { callbacks: [] } } });
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    const reported = () => aliveEmit.mock.calls.map(([, payload]) => payload.thinking);
    const sent = () => pushOutbox.mock.calls.map(([content]: any[]) => ({ type: content.content.data.type, turnEnd: content.meta?.turnEnd }));
    const text = (message: string) => client.sendAgentMessage('codex', { type: 'message', message });

    it('reports thinking at once', () => {
        client.keepAlive(true, 'remote');
        expect(reported()).toEqual([true]);
    });

    it('holds idle until the outbox has drained, so the last message lands first', async () => {
        client.keepAlive(true, 'remote');
        client.keepAlive(false, 'remote');
        client.keepAlive(false, 'remote'); // periodic heartbeat while the drain runs
        expect(reported()).toEqual([true]);
        releaseOutbox();
        await vi.waitFor(() => expect(reported()).toEqual([true, false]));
        client.keepAlive(false, 'remote');
        expect(reported()).toEqual([true, false, false]);
    });

    it('drops a pending idle when the agent goes busy again', async () => {
        client.keepAlive(true, 'remote');
        client.keepAlive(false, 'remote');
        client.keepAlive(true, 'remote');
        releaseOutbox();
        await Promise.resolve();
        await Promise.resolve();
        expect(reported()).toEqual([true, true]);
    });

    it('goes idle anyway when the outbox cannot drain', async () => {
        vi.useFakeTimers();
        client.keepAlive(true, 'remote');
        client.keepAlive(false, 'remote');
        await vi.advanceTimersByTimeAsync(10_000);
        expect(reported()).toEqual([true, false]);
    });

    it('sends the text a turn ends on marked, ahead of the records after it', () => {
        client.keepAlive(true, 'remote');
        text('first');
        client.sendAgentMessage('codex', { type: 'tool-call', callId: 'c1', name: 'Bash', input: {}, id: 't1' });
        text('last');
        client.sendAgentMessage('codex', { type: 'token_count', id: 'u1' } as any);
        client.sendAgentMessage('codex', { type: 'task_complete', id: 'd1' });
        expect(sent()).toEqual([{ type: 'message' }, { type: 'tool-call' }]);
        client.keepAlive(false, 'remote');
        expect(sent()).toEqual([
            { type: 'message' },
            { type: 'tool-call' },
            { type: 'message', turnEnd: true },
            { type: 'token_count' },
            { type: 'task_complete' },
        ]);
    });

    it('lets a held text go unmarked once the hold runs out', async () => {
        vi.useFakeTimers();
        client.keepAlive(true, 'remote');
        text('thinking out loud');
        await vi.advanceTimersByTimeAsync(999);
        expect(sent()).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(sent()).toEqual([{ type: 'message' }]);
        client.keepAlive(false, 'remote');
        expect(sent()).toEqual([{ type: 'message' }]);
    });

    it('holds only agent texts, not Claude tool calls or subagent texts', () => {
        const claude = (content: any[], extra: object = {}) => client.sendClaudeSessionMessage({ type: 'assistant', uuid: 'u', message: { role: 'assistant', content }, ...extra } as any);
        claude([{ type: 'tool_use', id: 'x', name: 'Bash', input: {} }]);
        claude([{ type: 'text', text: 'from a subagent' }], { isSidechain: true });
        expect(pushOutbox).toHaveBeenCalledTimes(2);
        claude([{ type: 'text', text: 'done' }]);
        expect(pushOutbox).toHaveBeenCalledTimes(2);
    });

    it('updates model metadata from main-thread Claude assistant messages even when usage is omitted', () => {
        const updateMetadata = vi.spyOn(client, 'updateMetadata').mockImplementation(() => {});
        const sendUsageReport = vi.spyOn(client, 'sendUsageReport').mockImplementation(() => {});

        // Sidechain message without usage must not change the main session model
        client.sendClaudeSessionMessage({
            type: 'assistant',
            uuid: 'u-sub',
            isSidechain: true,
            message: { role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'sub' }] },
        } as any);
        expect(updateMetadata).not.toHaveBeenCalled();
        expect(sendUsageReport).not.toHaveBeenCalled();

        // Main-thread message without usage still syncs model metadata without sending a zero usage report
        client.sendClaudeSessionMessage({
            type: 'assistant',
            uuid: 'u-main',
            isSidechain: false,
            message: { role: 'assistant', model: 'claude-opus-5-6', content: [{ type: 'text', text: 'hello' }] },
        } as any);
        expect(updateMetadata).toHaveBeenCalledTimes(1);
        expect(sendUsageReport).not.toHaveBeenCalled();
    });

    it('stamps Claude messages with their turn, and draws a new one after the turn ends', () => {
        const claude = (content: any[]) => client.sendClaudeSessionMessage({ type: 'assistant', uuid: 'u', message: { role: 'assistant', content } } as any);
        const turns = () => pushOutbox.mock.calls.map(([content]: any[]) => content.meta?.turn);
        claude([{ type: 'tool_use', id: 'a', name: 'Bash', input: {} }]);
        claude([{ type: 'tool_use', id: 'b', name: 'Bash', input: {} }]);
        client.endTurn();
        // A background task reporting in: Claude starts again with no prompt.
        claude([{ type: 'tool_use', id: 'c', name: 'Bash', input: {} }]);
        client.sendClaudeSessionMessage({ type: 'user', uuid: 'p', message: { role: 'user', content: 'a prompt' } } as any);
        const [first, second, resumed, prompt] = turns();
        expect(first).toEqual(expect.any(String));
        expect(second).toBe(first);
        expect(resumed).toEqual(expect.any(String));
        expect(resumed).not.toBe(first);
        expect(prompt).toBeUndefined();
    });

    it('stamps ACP messages with their turn, and draws a new one after task_complete or turn_aborted', () => {
        const turns = () => pushOutbox.mock.calls.map(([content]: any[]) => content.meta?.turn);
        const end = (type: 'task_complete' | 'turn_aborted') => client.sendAgentMessage('codex', { type, id: type });
        client.sendAgentMessage('codex', { type: 'tool-call', callId: 'a', name: 'orchestrator_exec', input: {}, id: 'a' } as any);
        end('task_complete');
        // A background task reporting in: the agent starts again with no prompt.
        client.sendAgentMessage('codex', { type: 'tool-call', callId: 'b', name: 'orchestrator_pend', input: {}, id: 'b' } as any);
        end('turn_aborted');
        client.sendAgentMessage('codex', { type: 'tool-call', callId: 'c', name: 'Bash', input: {}, id: 'c' } as any);
        const [first, firstEnd, resumed, resumedEnd, next] = turns();
        expect(first).toEqual(expect.any(String));
        expect(firstEnd).toBe(first);
        expect(resumed).toEqual(expect.any(String));
        expect(resumed).not.toBe(first);
        expect(resumedEnd).toBe(resumed);
        expect(next).not.toBe(resumed);
    });

    it('sends compact summaries as CLI-originated user records marked isCompactSummary', () => {
        client.sendCompactSummary('# Summary\n\nKept key state.');
        expect(pushOutbox).toHaveBeenCalledTimes(1);
        expect(pushOutbox).toHaveBeenCalledWith({
            role: 'user',
            content: {
                type: 'text',
                text: '# Summary\n\nKept key state.',
            },
            meta: {
                sentFrom: 'cli',
                isCompactSummary: true,
            },
        });
    });
});

describe('ApiSessionClient orchestrator callbacks', () => {
    type Callback = { runId: string; title: string; status: string; endedAt: string };
    let handlers: Record<string, (...args: any[]) => void>;
    let owed: Callback[];
    let pullGate: Promise<void>;
    let client: ApiSessionClient;
    let delivered: Array<{ text: string; hooks: MessageQueueItemHooks }>;
    const run1: Callback = { runId: 'run-1', title: 'build', status: 'completed', endedAt: '2026-11-03T00:00:01.000Z' };

    beforeEach(() => {
        handlers = {};
        owed = [];
        pullGate = Promise.resolve();
        mockIo.mockReturnValue({
            connect: vi.fn(), off: vi.fn(), close: vi.fn(), disconnect: vi.fn(), emit: vi.fn(),
            on: vi.fn((event: string, handler: (...args: any[]) => void) => { handlers[event] = handler; }),
            connected: true,
            volatile: { emit: vi.fn() },
        });
        // The server's ledger: an ack settles the rounds that ended by the time it names
        vi.spyOn(axios, 'post').mockImplementation(async (url: string, body: any) => {
            if (url.includes('/subsession-callbacks')) {
                return { data: { ok: true, data: { callbacks: [] } } };
            }
            if (url.endsWith('/callbacks/ack')) {
                owed = owed.filter((callback) => !body.runs.some((run: any) => run.runId === callback.runId && Date.parse(callback.endedAt) <= Date.parse(run.knownAt)));
                return { data: { ok: true } };
            }
            await pullGate;
            return { data: { ok: true, data: { callbacks: owed } } };
        });
        client = new ApiSessionClient('fake-token', {
            id: 'test-session-id',
            seq: 0,
            metadata: { path: '/tmp', host: 'localhost', homeDir: '/home/user', happyHomeDir: '/home/user/.happy-next', happyLibDir: '/home/user/.happy/lib', happyToolsDir: '/home/user/.happy/tools' },
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            encryptionKey: new Uint8Array(32),
            encryptionVariant: 'legacy',
        } as any, async () => new Uint8Array(32));
        vi.spyOn((client as any).sendSync, 'invalidateAndAwait').mockResolvedValue(undefined);
        vi.spyOn(client as any, 'pushOutbox').mockImplementation(() => {});
        delivered = [];
        client.onUserMessage((message, hooks) => delivered.push({ text: (message.content as any).text, hooks: hooks! }));
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    const settled = () => (client as any).callbackSync as Promise<void>;
    const runEnded = () => handlers.ephemeral({ type: 'orchestrator-run-terminal', runId: 'run-1', status: 'completed' });

    it('cancels a run as this session, which so is owed no callback for it', async () => {
        await client.orchestratorCancel('run-1', { reason: 'not needed' });
        expect(axios.post).toHaveBeenCalledWith(
            expect.stringMatching(/\/v1\/orchestrator\/runs\/run-1\/cancel$/),
            { reason: 'not needed', controllerSessionId: 'test-session-id' },
            expect.anything(),
        );
    });

    it('advertises the callback ledger in socket auth', () => {
        expect(mockIo).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({
            auth: expect.objectContaining({ supportsCallbackLedger: true }),
        }));
    });

    it('hands the agent each callback it is owed on connecting, and acks it once its queue takes it', async () => {
        owed = [run1];
        handlers.connect();
        await settled();
        expect(delivered).toHaveLength(1);
        expect(delivered[0].text).toContain('<orchestrator-callback>');
        expect(delivered[0].text).toContain('Run "build" (run-1) reached terminal state: completed.');

        delivered[0].hooks.taken();
        await settled();
        expect(owed).toEqual([]);
    });

    it('holds callbacks while the agent is in a turn, and hands them over when it ends', async () => {
        client.keepAlive(true, 'remote');
        owed = [run1];
        runEnded();
        await settled();
        expect(delivered).toEqual([]);

        client.keepAlive(false, 'remote');
        await settled();
        expect(delivered).toHaveLength(1);
    });

    it('hands a callback over once until it is acked, and again if the queue drops it unread', async () => {
        owed = [run1];
        handlers.connect();
        await settled();
        runEnded();
        await settled();
        expect(delivered).toHaveLength(1);

        delivered[0].hooks.dropped();
        await settled();
        expect(delivered).toHaveLength(2);
    });

    it('does not hand over a run a tool result showed ended, even from a pull already under way', async () => {
        let releasePull!: () => void;
        pullGate = new Promise((resolve) => { releasePull = resolve; });
        client.keepAlive(true, 'remote');
        owed = [run1];
        runEnded();
        // The agent sees the run end in a tool result and ends its turn before that pull returns
        void client.orchestratorCallbacksAck([{ runId: 'run-1', knownAt: run1.endedAt }]);
        client.keepAlive(false, 'remote');
        releasePull();
        await settled();
        expect(delivered).toEqual([]);
        expect(owed).toEqual([]);

        // A later round of the run is still owed
        owed = [{ ...run1, endedAt: '2026-11-03T00:00:09.000Z' }];
        runEnded();
        await settled();
        expect(delivered).toHaveLength(1);
    });
});

describe('ApiSessionClient pending steer', () => {
    let socket: any;
    let client: ApiSessionClient;
    let outboxDrains: Array<() => void>;
    let order: string[];

    beforeEach(() => {
        order = [];
        socket = {
            connect: vi.fn(), on: vi.fn(), off: vi.fn(), close: vi.fn(), disconnect: vi.fn(),
            emit: vi.fn((event: string, payload: any) => order.push(`${event}:${payload?.outcome ?? ''}`)),
            connected: true,
            volatile: { emit: vi.fn((_event: string, payload: any) => order.push(`alive:${payload.thinking}`)) },
        };
        mockIo.mockReturnValue(socket);
        client = new ApiSessionClient('fake-token', {
            id: 'test-session-id',
            seq: 0,
            metadata: { path: '/tmp', host: 'localhost', homeDir: '/home/user', happyHomeDir: '/home/user/.happy-next', happyLibDir: '/home/user/.happy/lib', happyToolsDir: '/home/user/.happy/tools' },
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            encryptionKey: new Uint8Array(32),
            encryptionVariant: 'legacy',
        } as any, async () => new Uint8Array(32));
        outboxDrains = [];
        vi.spyOn((client as any).sendSync, 'invalidateAndAwait').mockImplementation(
            () => new Promise<void>((resolve) => { outboxDrains.push(resolve); }),
        );
        vi.spyOn(axios, 'post').mockResolvedValue({ data: { ok: true, data: { callbacks: [] } } });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    function steerHandler() {
        return socket.on.mock.calls.find((args: any[]) => args[0] === 'pending-steer')[1];
    }

    it('says it handles pending-steer in the handshake', () => {
        expect(mockIo.mock.calls.at(-1)![1].auth.supportsPendingSteer).toBe(true);
    });

    it('hands the decrypted message to the handler and acks its answer', async () => {
        vi.spyOn(encryptionModule, 'decodeBase64').mockReturnValue(new Uint8Array([1]));
        vi.spyOn(encryptionModule, 'decrypt').mockReturnValue({ role: 'user', content: { type: 'text', text: 'also this' } } as any);
        const handler = vi.fn().mockResolvedValue({ accepted: true });
        client.onPendingSteer(handler);
        const ack = vi.fn();
        await steerHandler()({ sid: 'test-session-id', pendingId: 'p1', localId: 'l1', content: 'abc' }, ack);
        expect(handler).toHaveBeenCalledWith(expect.objectContaining({ content: { type: 'text', text: 'also this' } }), 'p1');
        expect(ack).toHaveBeenCalledWith({ accepted: true });
    });

    it('refuses when no agent takes steered messages, or the handler fails', async () => {
        const ack = vi.fn();
        await steerHandler()({ sid: 'test-session-id', pendingId: 'p1', localId: 'l1', content: 'abc' }, ack);
        expect(ack).toHaveBeenLastCalledWith({ accepted: false, reason: 'unsupported' });

        vi.spyOn(encryptionModule, 'decodeBase64').mockReturnValue(new Uint8Array([1]));
        vi.spyOn(encryptionModule, 'decrypt').mockReturnValue({ role: 'user', content: { type: 'text', text: 'x' } } as any);
        client.onPendingSteer(vi.fn().mockRejectedValue(new Error('not steerable')));
        await steerHandler()({ sid: 'test-session-id', pendingId: 'p1', localId: 'l1', content: 'abc' }, ack);
        expect(ack).toHaveBeenLastCalledWith({ accepted: false, reason: 'not steerable' });
    });

    it('reports read after the outbox drains, and the turn end after the report', async () => {
        client.keepAlive(true, 'remote');
        client.reportPendingSteer('p1', 'read');
        client.keepAlive(false, 'remote');
        await Promise.resolve();
        expect(order).toEqual(['alive:true']);
        outboxDrains.forEach((drain) => drain());
        await vi.waitFor(() => expect(order).toEqual(['alive:true', 'pending-steer-result:read', 'alive:false']));
        expect(socket.emit).toHaveBeenCalledWith('pending-steer-result', { sid: 'test-session-id', pendingId: 'p1', outcome: 'read' });
    });

    it('reports dropped at once, ahead of the idle heartbeat', async () => {
        client.keepAlive(true, 'remote');
        client.reportPendingSteer('p1', 'dropped');
        client.keepAlive(false, 'remote');
        await Promise.resolve();
        expect(order).toEqual(['alive:true', 'pending-steer-result:dropped']);
        outboxDrains.forEach((drain) => drain());
        await vi.waitFor(() => expect(order.at(-1)).toBe('alive:false'));
    });
});

describe('ApiSessionClient archived elsewhere', () => {
    let mockSocket: any;
    let mockSession: any;
    const key = new Uint8Array(32);
    const seal = (metadata: object) => encryptionModule.encodeBase64(encryptionModule.encrypt(key, 'legacy', metadata));
    const running = { path: '/tmp', host: 'localhost', lifecycleState: 'running' };
    const archived = { ...running, lifecycleState: 'archived', lifecycleStateSince: 1 };

    beforeEach(() => {
        mockSocket = { connect: vi.fn(), on: vi.fn(), off: vi.fn(), close: vi.fn(), disconnect: vi.fn(), emit: vi.fn(), connected: true };
        mockIo.mockReturnValue(mockSocket);
        mockSession = {
            id: 'test-session-id', seq: 0, metadata: running, metadataVersion: 3,
            agentState: null, agentStateVersion: 0, encryptionKey: key, encryptionVariant: 'legacy' as const,
        };
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    const handler = (event: string) => mockSocket.on.mock.calls.find((args: any[]) => args[0] === event)[1];
    const updateMetadata = (metadata: object, version: number) =>
        handler('update')({ body: { t: 'update-session', id: 'test-session-id', metadata: { value: seal(metadata), version } } });

    it('stops once when an update turns the session archived', () => {
        const client = new ApiSessionClient('fake-token', mockSession, async () => key);
        const onArchived = vi.fn();
        client.onArchived(onArchived);
        updateMetadata(archived, 4);
        updateMetadata({ ...archived, name: 'renamed' }, 5);
        expect(onArchived).toHaveBeenCalledOnce();
        expect(client.getMetadataSnapshot()?.lifecycleState).toBe('archived');
    });

    it('ignores its own archive, a stale update, and an archive already in place at start', () => {
        const client = new ApiSessionClient('fake-token', mockSession, async () => key);
        const onArchived = vi.fn();
        client.onArchived(onArchived);
        updateMetadata(archived, 3);
        updateMetadata({ ...archived, archivedBy: 'cli' }, 4);
        expect(onArchived).not.toHaveBeenCalled();

        mockSession = { ...mockSession, metadata: archived };
        const started = new ApiSessionClient('fake-token', mockSession, async () => key);
        started.onArchived(onArchived);
        updateMetadata(archived, 4);
        expect(onArchived).not.toHaveBeenCalled();
    });

    it('catches up on an archive written while it was offline once it reconnects', async () => {
        const get = vi.spyOn(axios, 'get').mockImplementation(async (url: string) => {
            if (url.endsWith('/metadata')) return { data: { metadata: seal(archived), metadataVersion: 7 } };
            return { data: {} };
        });
        const client = new ApiSessionClient('fake-token', mockSession, async () => key);
        const onArchived = vi.fn();
        client.onArchived(onArchived);
        handler('connect')();
        await vi.waitFor(() => expect(onArchived).toHaveBeenCalledOnce());
        expect(get).toHaveBeenCalledWith(expect.stringContaining('/v1/sessions/test-session-id/metadata'), expect.anything());
    });

    it('keeps running when the server has no metadata endpoint', async () => {
        const get = vi.spyOn(axios, 'get').mockRejectedValue({ response: { status: 404 } });
        const client = new ApiSessionClient('fake-token', mockSession, async () => key);
        const onArchived = vi.fn();
        client.onArchived(onArchived);
        handler('connect')();
        await vi.waitFor(() => expect(get).toHaveBeenCalled());
        expect(onArchived).not.toHaveBeenCalled();
        expect(client.getMetadataSnapshot()?.lifecycleState).toBe('running');
    });
});

describe('ApiSessionClient scheduledTaskCreate and scheduledTaskUpdate modelMode', () => {
    const key = new Uint8Array(32).fill(7);

    beforeEach(() => {
        mockIo.mockReturnValue({
            connect: vi.fn(), on: vi.fn(), off: vi.fn(), close: vi.fn(), disconnect: vi.fn(),
            emit: vi.fn(), connected: true, volatile: { emit: vi.fn() },
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    function createClient(metadataOverrides: Record<string, unknown> = {}) {
        return new ApiSessionClient('fake-token', {
            id: 'sess-current',
            seq: 0,
            metadata: {
                path: '/repo',
                host: 'mac',
                machineId: 'machine-1',
                flavor: 'antigravity',
                currentModelCode: 'gemini-4-neon',
                currentThoughtLevelCode: 'high',
                homeDir: '/home/user',
                happyHomeDir: '/home/user/.happy-next',
                happyLibDir: '/home/user/.happy/lib',
                happyToolsDir: '/home/user/.happy/tools',
                ...metadataOverrides,
            },
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            encryptionKey: key,
            encryptionVariant: 'legacy',
        } as any, async () => key);
    }

    it('inherits current session model and reasoning effort when modelMode is omitted for the same agent', async () => {
        let postedBody: any = null;
        vi.spyOn(axios, 'post').mockImplementation(async (_url: string, body: any) => {
            postedBody = body;
            return { data: { task: { id: body.id, enabled: true, scheduleSpec: body.scheduleSpec, timezone: body.timezone, machineId: body.machineId, sessionMode: body.sessionMode, reuseSessionId: body.reuseSessionId } } };
        });

        const client = createClient();
        const result = await client.scheduledTaskCreate({
            title: 'Check build',
            prompt: 'Check build status',
            scheduleSpec: { kind: 'daily', hour: 9, minute: 0 },
            reuseCurrentSession: true,
        });

        expect(result.modelMode).toBe('gemini-4-neon:high');
        expect(postedBody.reuseSessionId).toBe('sess-current');
    });

    it('does not inherit current session model when targeting a different agent or passing explicit default', async () => {
        vi.spyOn(axios, 'post').mockImplementation(async (_url: string, body: any) => ({
            data: { task: { id: body.id, enabled: true, scheduleSpec: body.scheduleSpec, timezone: body.timezone, machineId: body.machineId, sessionMode: body.sessionMode, reuseSessionId: body.reuseSessionId } },
        }));

        const client = createClient({ flavor: 'claude', model: 'claude-opus-4-6', reasoningEffort: 'high', currentModelCode: undefined, currentThoughtLevelCode: undefined });

        const differentAgent = await client.scheduledTaskCreate({
            title: 'Codex task',
            prompt: 'Run check',
            scheduleSpec: { kind: 'interval', everyMinutes: 30 },
            agent: 'codex',
        });
        expect(differentAgent.modelMode).toBeNull();

        const explicitDefault = await client.scheduledTaskCreate({
            title: 'Default model task',
            prompt: 'Run check',
            scheduleSpec: { kind: 'interval', everyMinutes: 30 },
            modelMode: 'default',
        });
        expect(explicitDefault.modelMode).toBe('default');
    });

    it('updates modelMode and permissionMode in scheduledTaskUpdate', async () => {
        let storedPayload = '';
        vi.spyOn(axios, 'post').mockImplementation(async (_url: string, body: any) => {
            storedPayload = body.sealedPayload;
            return { data: { task: { id: body.id, enabled: true, scheduleSpec: body.scheduleSpec, timezone: body.timezone, machineId: body.machineId, sessionMode: body.sessionMode, reuseSessionId: body.reuseSessionId } } };
        });
        vi.spyOn(axios, 'get').mockImplementation(async () => ({
            data: { task: { id: 'task-1', timezone: 'UTC', payloadVersion: 1, sealedPayload: storedPayload } },
        }));
        vi.spyOn(axios, 'patch').mockImplementation(async (_url: string, body: any) => ({
            data: { task: { id: 'task-1', enabled: true, scheduleSpec: body.scheduleSpec, timezone: body.timezone, sessionMode: body.sessionMode } },
        }));

        const client = createClient();
        await client.scheduledTaskCreate({
            title: 'Check build',
            prompt: 'Check build status',
            scheduleSpec: { kind: 'daily', hour: 9, minute: 0 },
        });

        const updated = await client.scheduledTaskUpdate({
            taskId: 'task-1',
            modelMode: 'claude-opus-4-6:medium',
            permissionMode: 'auto',
        });

        expect(updated.modelMode).toBe('claude-opus-4-6:medium');
        expect(updated.permissionMode).toBe('auto');
    });

    it('requires explicit directory when creating a scheduled task on another machine', async () => {
        const postSpy = vi.spyOn(axios, 'post').mockImplementation(async (_url: string, body: any) => ({
            data: { task: { id: body.id, enabled: true, scheduleSpec: body.scheduleSpec, timezone: body.timezone, machineId: body.machineId, sessionMode: body.sessionMode, reuseSessionId: body.reuseSessionId } },
        }));

        const client = createClient();

        await expect(client.scheduledTaskCreate({
            title: 'Remote check',
            prompt: 'Run check',
            scheduleSpec: { kind: 'daily', hour: 9, minute: 0 },
            machineId: 'machine-remote',
        })).rejects.toMatchObject({
            code: 'invalid_arguments',
            message: expect.stringContaining('--directory'),
        });
        expect(postSpy).not.toHaveBeenCalled();

        const created = await client.scheduledTaskCreate({
            title: 'Remote check',
            prompt: 'Run check',
            scheduleSpec: { kind: 'daily', hour: 9, minute: 0 },
            machineId: 'machine-remote',
            directory: '/Users/dev/project',
        });
        expect(created.machineId).toBe('machine-remote');
        expect(created.directory).toBe('/Users/dev/project');
        expect(postSpy).toHaveBeenCalledTimes(1);

        await expect(client.scheduledTaskCreate({
            title: 'Remote reuse',
            prompt: 'Run check',
            scheduleSpec: { kind: 'daily', hour: 9, minute: 0 },
            machineId: 'machine-remote',
            directory: '/Users/dev/project',
            reuseCurrentSession: true,
        })).rejects.toMatchObject({
            code: 'invalid_arguments',
            message: expect.stringContaining('--reuse-current-session'),
        });
        expect(postSpy).toHaveBeenCalledTimes(1);
    });
});

describe('ApiSessionClient subsessionControl', () => {
    const key = new Uint8Array(32).fill(9);
    const sealMeta = (metadata: object) =>
        encryptionModule.encodeBase64(encryptionModule.encrypt(key, 'legacy', metadata));

    let emitWithAck: ReturnType<typeof vi.fn>;
    let savedInitialPermissionMode: string | undefined;
    let savedInitialModelMode: string | undefined;

    beforeEach(() => {
        savedInitialPermissionMode = process.env.HAPPY_INITIAL_PERMISSION_MODE;
        savedInitialModelMode = process.env.HAPPY_INITIAL_MODEL_MODE;
        delete process.env.HAPPY_INITIAL_PERMISSION_MODE;
        delete process.env.HAPPY_INITIAL_MODEL_MODE;
        emitWithAck = vi.fn();
        mockIo.mockReturnValue({
            connect: vi.fn(),
            on: vi.fn(),
            off: vi.fn(),
            close: vi.fn(),
            disconnect: vi.fn(),
            emit: vi.fn(),
            connected: true,
            volatile: { emit: vi.fn() },
            timeout: vi.fn(() => ({ emitWithAck })),
        });
    });

    afterEach(() => {
        if (savedInitialPermissionMode === undefined) {
            delete process.env.HAPPY_INITIAL_PERMISSION_MODE;
        } else {
            process.env.HAPPY_INITIAL_PERMISSION_MODE = savedInitialPermissionMode;
        }
        if (savedInitialModelMode === undefined) {
            delete process.env.HAPPY_INITIAL_MODEL_MODE;
        } else {
            process.env.HAPPY_INITIAL_MODEL_MODE = savedInitialModelMode;
        }
        vi.restoreAllMocks();
    });

    function createClient(encryptionVariant: 'legacy' | 'dataKey' = 'legacy') {
        return new ApiSessionClient('fake-token', {
            id: 'parent-1',
            seq: 0,
            metadata: { path: '/repo', host: 'apang', machineId: 'm-1' },
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            encryptionKey: key,
            encryptionVariant,
        } as any, async () => key);
    }

    it('surfaces plaintext RPC handler rejection instead of silently returning archived_offline', async () => {
        emitWithAck.mockResolvedValue({
            ok: true,
            result: { error: 'This method takes encrypted params only' },
        });
        const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: { ok: true } });
        vi.spyOn(axios, 'get').mockResolvedValue({ data: { ok: true, data: { subsessions: [] } } } as any);

        const client = createClient();
        await expect(client.subsessionControl('sub-1', 'archive')).rejects.toMatchObject({
            code: 'subsession_control_failed',
            message: 'This method takes encrypted params only',
        });
        expect(post).not.toHaveBeenCalled();
    });

    it('does not treat RPC timeout or transient errors as offline archive', async () => {
        emitWithAck.mockRejectedValue(new Error('operation has timed out'));
        const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: { ok: true } });
        const get = vi.spyOn(axios, 'get').mockResolvedValue({ data: { ok: true, data: { subsessions: [] } } } as any);

        const client = createClient();
        await expect(client.subsessionControl('sub-live', 'archive')).rejects.toThrow('operation has timed out');
        expect(post).not.toHaveBeenCalled();
        expect(get).not.toHaveBeenCalledWith(expect.stringContaining('/metadata'), expect.anything());
    });

    it('marks an offline subsession inactive on the server and skips metadata write under dataKey variant', async () => {
        emitWithAck.mockResolvedValue({ ok: false, error: 'RPC method not available' });
        const post = vi.spyOn(axios, 'post').mockResolvedValue({
            data: { ok: true, data: { subsessionId: 'sub-dk', active: false, status: 'archived' } },
        });
        const get = vi.spyOn(axios, 'get').mockResolvedValue({ data: {} });

        const client = createClient('dataKey');
        const result = await client.subsessionControl('sub-dk', 'archive');

        expect(result).toEqual({
            ok: true,
            sessionId: 'sub-dk',
            action: 'archive',
            status: 'archived_offline',
        });
        expect(post).toHaveBeenCalledWith(
            expect.stringContaining('/v1/subsessions/sub-dk/archive'),
            {},
            expect.objectContaining({ headers: { Authorization: 'Bearer fake-token' } }),
        );
        expect(get).not.toHaveBeenCalledWith(expect.stringContaining('/metadata'), expect.anything());
        expect(emitWithAck.mock.calls.find(([event]) => event === 'update-metadata')).toBeUndefined();
    });

    it('marks an offline subsession inactive on the server and writes archived metadata on archive', async () => {
        emitWithAck.mockImplementation(async (event: string, payload: any) => {
            if (event === 'rpc-call') {
                return { ok: false, error: 'RPC method not available' };
            }
            if (event === 'update-metadata') {
                return { result: 'success', version: payload.expectedVersion + 1, metadata: payload.metadata };
            }
            return { ok: true };
        });

        const post = vi.spyOn(axios, 'post').mockResolvedValue({
            data: { ok: true, data: { subsessionId: 'sub-offline', active: false, status: 'stopped' } },
        });
        const get = vi.spyOn(axios, 'get').mockResolvedValue({
            data: {
                metadata: sealMeta({ path: '/repo', host: 'apang', lifecycleState: 'running' }),
                metadataVersion: 3,
            },
        });

        const client = createClient();
        const result = await client.subsessionControl('sub-offline', 'archive');

        expect(result).toEqual({
            ok: true,
            sessionId: 'sub-offline',
            action: 'archive',
            status: 'archived_offline',
        });
        expect(post).toHaveBeenCalledWith(
            expect.stringContaining('/v1/subsessions/sub-offline/archive'),
            {},
            expect.objectContaining({ headers: { Authorization: 'Bearer fake-token' } }),
        );
        expect(get).toHaveBeenCalledWith(
            expect.stringContaining('/v1/sessions/sub-offline/metadata'),
            expect.anything(),
        );

        const updateCall = emitWithAck.mock.calls.find(([event]) => event === 'update-metadata');
        expect(updateCall).toBeDefined();
        expect(updateCall?.[1].sid).toBe('sub-offline');
        expect(updateCall?.[1].expectedVersion).toBe(3);
        const updatedMeta = encryptionModule.decrypt(
            key,
            'legacy',
            encryptionModule.decodeBase64(updateCall?.[1].metadata),
        ) as any;
        expect(updatedMeta.lifecycleState).toBe('archived');
        expect(updatedMeta.archivedBy).toBe('cli');
    });

    it('omits directory on remote machine peerCreateSession when directory is not explicitly provided', async () => {
        let capturedSealed: any = null;
        emitWithAck.mockImplementation(async (event: string, payload: any) => {
            if (event === 'rpc-call' && payload.method === 'm-remote:session-peer-spawn') {
                capturedSealed = payload.params;
                const { sealPeerPayload } = await import('@/cli/sessionPeer');
                return {
                    ok: true,
                    result: sealPeerPayload({
                        v: 1,
                        purpose: 'session-peer-response',
                        ok: true,
                        sessionId: 'sess-remote-1',
                        machineId: 'm-remote',
                        directory: '/home/remote',
                    }, key),
                };
            }
            return { ok: true };
        });

        const client = createClient('dataKey');
        const created = await client.peerCreateSession({ machineId: 'm-remote', agent: 'codex' });
        expect(created).toEqual({
            sessionId: 'sess-remote-1',
            machineId: 'm-remote',
            directory: '/home/remote',
            permissionMode: 'default',
            notificationsMuted: false,
        });

        const { openPeerPayload } = await import('@/cli/sessionPeer');
        const req = openPeerPayload<any>(capturedSealed, key, { purpose: 'session-peer-spawn' });
        expect(req.directory).toBeUndefined();
    });

    it('returns enriched summary counts and decrypted callback metadata in subsessionList', async () => {
        const { sealSubsessionSummary } = await import('@/cli/subsession');
        const sealedSummary = sealSubsessionSummary({
            title: 'Audit worker',
            summary: 'All checks green after fixing lint.',
            error: null,
            flavor: 'codex',
            machineId: 'm-2',
            path: '/srv/app',
            modelMode: 'gpt-6.3-astra:high',
            permissionMode: 'full-auto',
            worktreeBranchName: 'subsession/audit',
            nativeSessionId: 'codex-thread-9',
        }, key);

        vi.spyOn(axios, 'get').mockResolvedValue({
            data: {
                ok: true,
                data: {
                    parentSessionId: 'parent-1',
                    subsessions: [
                        {
                            id: 'sub-done',
                            parentSessionId: 'parent-1',
                            depth: 1,
                            batchId: 'batch-a',
                            status: 'completed',
                            active: false,
                            createdAt: 100,
                            updatedAt: 200,
                            lastMessageAt: 190,
                            sealedSummary,
                            lastEndedAt: 200,
                        },
                        {
                            id: 'sub-fail',
                            parentSessionId: 'parent-1',
                            depth: 1,
                            batchId: 'batch-a',
                            status: 'failed',
                            active: false,
                            createdAt: 100,
                            updatedAt: 210,
                            lastMessageAt: 205,
                            sealedSummary: sealSubsessionSummary({
                                title: 'Build worker',
                                summary: null,
                                error: 'tsc exited with code 2',
                                flavor: 'claude',
                                machineId: 'm-1',
                                path: '/repo',
                            }, key),
                        },
                    ],
                },
            },
        });

        const client = createClient('dataKey');
        const listed = await client.subsessionList({ batchId: 'batch-a' });
        expect(listed.summary).toEqual({
            total: 2,
            running: 0,
            completed: 1,
            failed: 1,
            stopped: 0,
            archived: 0,
        });
        expect(listed.subsessions[0]).toMatchObject({
            sessionId: 'sub-done',
            title: 'Audit worker',
            flavor: 'codex',
            modelMode: 'gpt-6.3-astra:high',
            permissionMode: 'full-auto',
            worktreeBranch: 'subsession/audit',
            outputSummary: 'All checks green after fixing lint.',
            lastError: null,
        });
        expect(listed.subsessions[1]).toMatchObject({
            sessionId: 'sub-fail',
            lastError: 'tsc exited with code 2',
        });
    });

    it('falls back to persisted callback summary on offline subsessionRead (dataKey) and omits messages by default', async () => {
        const { sealSubsessionSummary } = await import('@/cli/subsession');
        emitWithAck.mockResolvedValue({ ok: false, error: 'RPC method not available' });
        vi.spyOn(axios, 'get').mockResolvedValue({
            data: {
                ok: true,
                data: {
                    subsession: {
                        id: 'sub-offline-read',
                        parentSessionId: 'parent-1',
                        depth: 1,
                        batchId: null,
                        status: 'completed',
                        active: false,
                        createdAt: 100,
                        updatedAt: 250,
                        lastMessageAt: 240,
                        sealedSummary: sealSubsessionSummary({
                            title: 'Offline Worker',
                            summary: 'Final offline summary output',
                            error: null,
                            flavor: 'claude',
                            machineId: 'm-1',
                            path: '/repo',
                        }, key),
                        lastEndedAt: 250,
                    },
                },
            },
        });

        const client = createClient('dataKey');
        const defaultRead = await client.subsessionRead({ subsessionId: 'sub-offline-read' });
        expect(defaultRead).toMatchObject({
            sessionId: 'sub-offline-read',
            title: 'Offline Worker',
            status: 'completed',
            busy: false,
            offline: true,
            source: 'callback_summary',
            messageCount: 1,
        });
        expect(defaultRead.quotedData).toContain('Final offline summary output');
        expect(defaultRead.messages).toBeUndefined();

        const withMessages = await client.subsessionRead({ subsessionId: 'sub-offline-read', includeMessages: true });
        expect(withMessages.messages).toHaveLength(1);
        expect(withMessages.messages?.[0].text).toBe('Final offline summary output');
    });

    it('wakes and resumes an offline subsession automatically on subsessionSend', async () => {
        const { openPeerPayload, sealPeerPayload } = await import('@/cli/sessionPeer');
        const { sealSubsessionSummary } = await import('@/cli/subsession');

        let spawnPayload: any = null;
        emitWithAck.mockImplementation(async (event: string, payload: any) => {
            if (event !== 'rpc-call') return { ok: true };
            if (payload.method === 'sub-sleeping:session-peer-send') {
                return { ok: false, error: 'RPC method not available' };
            }
            if (payload.method === 'm-2:session-peer-spawn') {
                spawnPayload = openPeerPayload<any>(payload.params, key, { purpose: 'session-peer-spawn' });
                return {
                    ok: true,
                    result: sealPeerPayload({
                        v: 1,
                        purpose: 'session-peer-response',
                        ok: true,
                        sessionId: 'sub-woken-2',
                        machineId: 'm-2',
                        directory: '/srv/worktree-1',
                        worktreeBasePath: '/srv/repo',
                        worktreeBranchName: 'subsession/fix',
                    }, key),
                };
            }
            if (payload.method === 'sub-woken-2:session-peer-send') {
                return {
                    ok: true,
                    result: sealPeerPayload({
                        v: 1,
                        purpose: 'session-peer-response',
                        ok: true,
                        accepted: true,
                        sessionId: 'sub-woken-2',
                        chainId: 'chain-woken',
                        depth: 1,
                        maxDepth: 6,
                    }, key),
                };
            }
            return { ok: false, error: 'unexpected method' };
        });

        vi.spyOn(axios, 'get').mockResolvedValue({
            data: {
                ok: true,
                data: {
                    subsession: {
                        id: 'sub-sleeping',
                        parentSessionId: 'parent-1',
                        depth: 1,
                        batchId: 'batch-w',
                        status: 'completed',
                        active: false,
                        createdAt: 100,
                        updatedAt: 250,
                        lastMessageAt: 240,
                        sealedSummary: sealSubsessionSummary({
                            title: 'Fix auth bug',
                            summary: 'Done part 1',
                            flavor: 'claude',
                            machineId: 'm-2',
                            path: '/srv/worktree-1',
                            nativeSessionId: 'claude-native-42',
                            worktreeBasePath: '/srv/repo',
                            worktreeBranchName: 'subsession/fix',
                            modelMode: 'claude-sonnet-5-5:high',
                            permissionMode: 'bypassPermissions',
                        }, key),
                    },
                },
            },
        });

        const client = createClient('dataKey');
        const sent = await client.subsessionSend({
            subsessionId: 'sub-sleeping',
            message: 'Now also add tests',
        });

        expect(sent).toMatchObject({
            accepted: true,
            sessionId: 'sub-woken-2',
            resumedFromSessionId: 'sub-sleeping',
            wokeOfflineSession: true,
            chainId: 'chain-woken',
        });
        expect(sent.note).toContain('sub-woken-2');
        expect(spawnPayload).toMatchObject({
            targetMachineId: 'm-2',
            directory: '/srv/worktree-1',
            agent: 'claude',
            resumeSubsessionId: 'sub-sleeping',
            resumeSessionId: 'claude-native-42',
            worktreeBasePath: '/srv/repo',
            worktreeBranchName: 'subsession/fix',
            subsession: expect.objectContaining({
                parentSessionId: 'parent-1',
                batchId: 'batch-w',
                depth: 1,
            }),
        });
    });

    it('refuses to wake an archived offline subsession on subsessionSend', async () => {
        emitWithAck.mockResolvedValue({ ok: false, error: 'RPC method not available' });
        vi.spyOn(axios, 'get').mockResolvedValue({
            data: {
                ok: true,
                data: {
                    subsession: {
                        id: 'sub-archived-1',
                        parentSessionId: 'parent-1',
                        depth: 1,
                        batchId: null,
                        status: 'archived',
                        active: false,
                        createdAt: 100,
                        updatedAt: 250,
                        lastMessageAt: 240,
                        sealedSummary: null,
                    },
                },
            },
        });

        const client = createClient('dataKey');
        await expect(
            client.subsessionSend({ subsessionId: 'sub-archived-1', message: 'wake up' }),
        ).rejects.toMatchObject({
            code: 'subsession_archived',
        });
        expect(
            emitWithAck.mock.calls.find(([, payload]) => payload?.method?.endsWith(':session-peer-spawn')),
        ).toBeUndefined();
    });

    it('persists server archived status on online subsession archive', async () => {
        const { sealPeerPayload } = await import('@/cli/sessionPeer');
        emitWithAck.mockResolvedValue({
            ok: true,
            result: sealPeerPayload({
                v: 1,
                purpose: 'session-peer-response',
                ok: true,
                sessionId: 'sub-online-arch',
                action: 'archive',
                status: 'archived',
            }, key),
        });
        const postSpy = vi.spyOn(axios, 'post').mockResolvedValue({ data: { ok: true } });
        vi.spyOn(axios, 'get').mockResolvedValue({ data: { ok: true, data: { subsessions: [] } } } as any);

        const client = createClient('dataKey');
        const res = await client.subsessionControl('sub-online-arch', 'archive');

        expect(res).toMatchObject({ ok: true, sessionId: 'sub-online-arch', action: 'archive', status: 'archived' });
        expect(postSpy).toHaveBeenCalledWith(
            expect.stringContaining('/v1/subsessions/sub-online-arch/archive'),
            {},
            expect.objectContaining({ headers: expect.any(Object) }),
        );
    });

    it('records subsession output text for Codex and ACP agent messages without scheduledTaskBootstrap', async () => {
        const client = createClient('dataKey');
        (client as any).metadata = {
            ...(client as any).metadata,
            flavor: 'codex',
            subsession: {
                parentSessionId: 'parent-1',
                depth: 1,
                autoCallback: true,
                status: 'running',
            },
        };
        (client as any).subsessionTurnActive = true;

        client.sendAgentMessage('codex', { type: 'message', message: 'CODEX-ACP-RESULT-42' });
        expect((client as any).subsessionLastText).toBe('CODEX-ACP-RESULT-42');

        client.sendCodexMessage({ type: 'message', message: 'CODEX-DIRECT-RESULT-99' });
        expect((client as any).subsessionLastText).toBe('CODEX-DIRECT-RESULT-99');
    });

    it('tracks live permission-mode-changed RPC and inherits mapped permissionMode in subsessionCreate while rejecting invalid explicit modes', async () => {
        const { openPeerPayload, sealPeerPayload } = await import('@/cli/sessionPeer');
        const client = createClient('dataKey');
        (client as any).metadata = {
            ...(client as any).metadata,
            flavor: 'claude',
            machineId: 'm-1',
            path: '/workspace',
        };

        // Simulate live permission-mode-changed RPC accepted by the session
        const { encodeBase64, encrypt } = await import('@/api/encryption');
        client.rpcHandlerManager.registerHandler('permission-mode-changed', async () => true);
        const encryptedParams = encodeBase64(encrypt(key, 'dataKey', { mode: 'acceptEdits' }));
        await client.rpcHandlerManager.handleRequest({
            method: `${client.sessionId}:permission-mode-changed`,
            params: encryptedParams,
        });
        expect((client as any).lastObservedPermissionMode).toBe('acceptEdits');

        let sentToCodex: any = null;
        emitWithAck.mockImplementation(async (event: string, payload: any) => {
            if (event !== 'rpc-call') return { ok: true };
            if (payload.method === 'm-1:session-peer-spawn') {
                const spawnReq = openPeerPayload<any>(payload.params, key, { purpose: 'session-peer-spawn' });
                const spawnedId = spawnReq.agent === 'claude' ? 'sub-claude-yolo' : 'sub-codex-inherited';
                return {
                    ok: true,
                    result: sealPeerPayload({
                        v: 1,
                        purpose: 'session-peer-response',
                        ok: true,
                        sessionId: spawnedId,
                        machineId: 'm-1',
                        directory: '/workspace',
                    }, key),
                };
            }
            if (payload.method === 'sub-codex-inherited:session-peer-send' || payload.method === 'sub-claude-yolo:session-peer-send') {
                const openedSend = openPeerPayload<any>(payload.params, key, { purpose: 'session-peer-send' });
                if (payload.method === 'sub-codex-inherited:session-peer-send') {
                    sentToCodex = openedSend;
                }
                const targetId = payload.method.split(':')[0];
                return {
                    ok: true,
                    result: sealPeerPayload({
                        v: 1,
                        purpose: 'session-peer-response',
                        ok: true,
                        accepted: true,
                        sessionId: targetId,
                        chainId: 'chain-1',
                        depth: 1,
                        maxDepth: 6,
                    }, key),
                };
            }
            return { ok: false, error: 'unexpected' };
        });

        const created = await client.subsessionCreate([{
            agent: 'codex',
            prompt: 'Run tests',
        }]);
        // Parent claude acceptEdits maps upward to codex full-auto
        expect(created.subsessions[0].permissionMode).toBe('full-auto');
        expect(sentToCodex?.permissionMode).toBe('full-auto');

        // Explicit invalid permissionMode for subsession (anything other than empty/default/yolo) is rejected before spawn
        await expect(
            client.subsessionCreate([{
                agent: 'codex',
                permissionMode: 'full-auto',
                prompt: 'Should fail',
            }]),
        ).rejects.toMatchObject({
            code: 'invalid_permission_mode',
        });

        // Explicit 'yolo' on claude subsession maps to 'bypassPermissions', and subsessionSend rejects non-default/yolo
        const createdClaude = await client.subsessionCreate([{
            agent: 'claude',
            permissionMode: 'yolo',
            prompt: 'Run claude task',
        }]);
        expect(createdClaude.subsessions[0].permissionMode).toBe('bypassPermissions');

        await expect(
            client.subsessionSend({
                subsessionId: 'sub-codex-inherited',
                message: 'follow up',
                permissionMode: 'full-auto',
            }),
        ).rejects.toMatchObject({
            code: 'invalid_permission_mode',
        });

        // subsessionSend with 'yolo' translates to target codex flavor's 'full-auto'
        sentToCodex = null;
        await client.subsessionSend({
            subsessionId: 'sub-codex-inherited',
            message: 'follow up in yolo',
            permissionMode: 'yolo',
        });
        expect(sentToCodex?.permissionMode).toBe('full-auto');
    });

    it('inherits mapped permissionMode on peerCreateSession even without prompt and includes cached lastSummary for online subsessions', async () => {
        const { openPeerPayload, sealPeerPayload } = await import('@/cli/sessionPeer');
        const client = createClient('dataKey');
        (client as any).metadata = {
            ...(client as any).metadata,
            flavor: 'antigravity',
            machineId: 'm-1',
            path: '/workspace',
            permissionMode: 'yolo',
        };
        (client as any).lastObservedPermissionMode = 'yolo';

        let spawnPayload: any = null;
        emitWithAck.mockImplementation(async (event: string, payload: any) => {
            if (event !== 'rpc-call') return { ok: true };
            if (payload.method === 'm-1:session-peer-spawn') {
                spawnPayload = openPeerPayload<any>(payload.params, key, { purpose: 'session-peer-spawn' });
                return {
                    ok: true,
                    result: sealPeerPayload({
                        v: 1,
                        purpose: 'session-peer-response',
                        ok: true,
                        sessionId: 'peer-codex-1',
                        machineId: 'm-1',
                        directory: '/workspace',
                    }, key),
                };
            }
            return { ok: false, error: 'unexpected' };
        });

        const peer = await client.peerCreateSession({ agent: 'codex' });
        expect(peer.permissionMode).toBe('full-auto');
        expect(peer.note).toBeUndefined();
        expect(spawnPayload?.permissionMode).toBe('full-auto');

        // Online subsession snapshot still picks up cached lastSummary from cachedDirectory
        const snap = (client as any).resolveSubsessionSnapshot({
            sessionId: 'sub-online-summary',
            peerInfo: {
                sessionId: 'sub-online-summary',
                title: 'Online Codex',
                flavor: 'codex',
                machineId: 'm-1',
                host: 'apang',
                path: '/workspace',
                active: true,
                busy: false,
                busyReason: null,
                autoCallDepth: 0,
                maxAutoCallDepth: 6,
            },
            sealedSummary: null,
            accountKey: key,
            cachedDirectory: {
                'sub-online-summary': {
                    sessionId: 'sub-online-summary',
                    title: 'Online Codex',
                    flavor: 'codex',
                    machineId: 'm-1',
                    host: 'apang',
                    path: '/workspace',
                    updatedAt: Date.now(),
                    lastSummary: 'ONLINE-CACHED-SUMMARY-123',
                },
            },
        });
        expect(snap.lastSummary).toBe('ONLINE-CACHED-SUMMARY-123');
    });

    it('passes kind=text, fixes forward afterSeq pagination, supports beforeSeq/seq/charOffset/maxChars, and stays compatible with older peer CLIs', async () => {
        const { encodeBase64, encrypt } = await import('@/api/encryption');
        const { openPeerPayload, sealPeerPayload, SESSION_PEER_READ_RPC } = await import('@/cli/sessionPeer');

        const encMsg = (seq: number, text: string) => ({
            seq,
            createdAt: seq * 1000,
            content: {
                t: 'encrypted',
                c: encodeBase64(encrypt(key, 'dataKey', {
                    role: 'agent',
                    content: { type: 'acp', data: { type: 'message', message: text } },
                })),
            },
        });

        const client = createClient('dataKey');
        const rpcManager = (client as any).rpcHandlerManager;

        // 1. Forward pagination (afterSeq): returns head slice(0, limit) without skipping intermediate messages
        const getSpy = vi.spyOn(axios, 'get').mockResolvedValueOnce({
            data: {
                messages: [
                    encMsg(11, 'msg-11'),
                    encMsg(12, 'msg-12'),
                    encMsg(13, 'msg-13'),
                    encMsg(14, 'msg-14'),
                ],
                hasMore: false,
            },
        });

        const forwardSealed = await rpcManager.invokeLocal(
            SESSION_PEER_READ_RPC,
            sealPeerPayload({
                v: 1,
                purpose: 'session-peer-read',
                fromSessionId: 'parent-1',
                targetSessionId: client.sessionId,
                afterSeq: 10,
                limit: 2,
                issuedAt: Date.now(),
            }, key),
        );
        const forwardRes = openPeerPayload<any>(forwardSealed, key, { purpose: 'session-peer-response' });
        expect(getSpy).toHaveBeenLastCalledWith(
            expect.stringContaining(`/v3/sessions/${client.sessionId}/messages`),
            expect.objectContaining({
                params: expect.objectContaining({
                    kind: 'text',
                    after_seq: 10,
                }),
            }),
        );
        expect(forwardRes.messages.map((m: any) => m.seq)).toEqual([11, 12]);
        expect(forwardRes.hasMore).toBe(true);
        expect(forwardRes.oldestSeq).toBe(11);
        expect(forwardRes.newestSeq).toBe(12);
        expect(forwardRes.totalReturnedChars).toBe('msg-11'.length + 'msg-12'.length);

        // 2. Backward pagination (beforeSeq): server returns newest-first, client reverses and prioritizes newest
        getSpy.mockResolvedValueOnce({
            data: {
                messages: [
                    encMsg(9, 'N'.repeat(400)),
                    encMsg(8, 'E'.repeat(500)),
                    encMsg(7, 'O'.repeat(500)),
                ],
                hasMore: false,
            },
        });
        const backwardSealed = await rpcManager.invokeLocal(
            SESSION_PEER_READ_RPC,
            sealPeerPayload({
                v: 1,
                purpose: 'session-peer-read',
                fromSessionId: 'parent-1',
                targetSessionId: client.sessionId,
                beforeSeq: 10,
                limit: 3,
                maxChars: 600,
                issuedAt: Date.now(),
            }, key),
        );
        const backwardRes = openPeerPayload<any>(backwardSealed, key, { purpose: 'session-peer-response' });
        expect(getSpy).toHaveBeenLastCalledWith(
            expect.stringContaining(`/v3/sessions/${client.sessionId}/messages`),
            expect.objectContaining({
                params: expect.objectContaining({
                    kind: 'text',
                    before_seq: 10,
                }),
            }),
        );
        expect(backwardRes.messages.map((m: any) => m.seq)).toEqual([8, 9]);
        expect(backwardRes.messages[1].text).toBe('N'.repeat(400));
        expect(backwardRes.messages[0]).toMatchObject({
            seq: 8,
            text: 'E'.repeat(200),
            totalChars: 500,
            charOffset: 0,
            truncated: true,
            nextCharOffset: 200,
        });
        expect(backwardRes.hasMore).toBe(true);
        expect(backwardRes.oldestSeq).toBe(8);
        expect(backwardRes.newestSeq).toBe(9);
        expect(backwardRes.totalReturnedChars).toBe(600);

        // 3. Exact seq + charOffset + maxChars lossless continuation
        const fullText = '0123456789'.repeat(10); // 100 chars
        getSpy.mockResolvedValueOnce({
            data: {
                messages: [encMsg(42, fullText)],
                hasMore: true,
            },
        });
        const exactSealed = await rpcManager.invokeLocal(
            SESSION_PEER_READ_RPC,
            sealPeerPayload({
                v: 1,
                purpose: 'session-peer-read',
                fromSessionId: 'parent-1',
                targetSessionId: client.sessionId,
                seq: 42,
                charOffset: 60,
                maxChars: 25,
                issuedAt: Date.now(),
            }, key),
        );
        const exactRes = openPeerPayload<any>(exactSealed, key, { purpose: 'session-peer-response' });
        expect(getSpy).toHaveBeenLastCalledWith(
            expect.stringContaining(`/v3/sessions/${client.sessionId}/messages`),
            expect.objectContaining({
                params: {
                    after_seq: 41,
                    limit: 1,
                    kind: 'text',
                },
            }),
        );
        expect(exactRes.hasMore).toBe(false);
        expect(exactRes.messages).toEqual([{
            seq: 42,
            createdAt: 42_000,
            role: 'assistant',
            text: fullText.slice(60, 85),
            totalChars: 100,
            charOffset: 60,
            truncated: true,
            nextCharOffset: 85,
        }]);

        // 4. Backward compatibility: caller computes oldestSeq/newestSeq/totalReturnedChars when target CLI omits them
        emitWithAck.mockResolvedValueOnce({
            ok: true,
            result: sealPeerPayload({
                v: 1,
                purpose: 'session-peer-response',
                ok: true,
                sessionId: 'legacy-peer-1',
                title: 'Old CLI',
                messages: [
                    { seq: 3, createdAt: 300, role: 'user', text: 'hello' },
                    { seq: 4, createdAt: 400, role: 'assistant', text: 'world!' },
                ],
                hasMore: false,
            }, key),
        });
        const legacyRead = await client.peerReadSession({ sessionId: 'legacy-peer-1', includeMessages: true });
        expect(legacyRead).toMatchObject({
            sessionId: 'legacy-peer-1',
            oldestSeq: 3,
            newestSeq: 4,
            totalReturnedChars: 11,
            messageCount: 2,
        });
    });

    it('records up to 64_000 chars for offline subsession summaries and supports lossless continuation via subsessionRead', async () => {
        const { sealSubsessionSummary } = await import('@/cli/subsession');

        // Verify SUBSESSION_LAST_TEXT_MAX_CHARS >= 40_000 (64_000)
        const worker = createClient('dataKey');
        (worker as any).metadata = {
            ...(worker as any).metadata,
            subsession: { parentSessionId: 'parent-1', depth: 1, autoCallback: true, status: 'running' },
        };
        (worker as any).subsessionTurnActive = true;
        const longOutput = `${'X'.repeat(32_000)}${'Y'.repeat(8_000)}`; // 40,000 chars
        worker.sendAgentMessage('codex', { type: 'message', message: longOutput });
        expect((worker as any).subsessionLastText).toHaveLength(40_000);

        // Verify offline subsessionRead truncates at 32_000 by default and continues losslessly with --seq 0 --char-offset 32000
        emitWithAck.mockResolvedValue({ ok: false, error: 'RPC method not available' });
        vi.spyOn(axios, 'get').mockResolvedValue({
            data: {
                ok: true,
                data: {
                    subsession: {
                        id: 'sub-long-offline',
                        parentSessionId: 'parent-1',
                        depth: 1,
                        batchId: null,
                        status: 'completed',
                        active: false,
                        createdAt: 100,
                        updatedAt: 250,
                        lastMessageAt: 240,
                        sealedSummary: sealSubsessionSummary({
                            title: 'Long Offline Worker',
                            summary: longOutput,
                            flavor: 'codex',
                            machineId: 'm-1',
                            path: '/repo',
                        }, key),
                        lastEndedAt: 250,
                    },
                },
            },
        });

        const parent = createClient('dataKey');
        const firstPage = await parent.subsessionRead({ subsessionId: 'sub-long-offline', includeMessages: true });
        expect(firstPage.totalReturnedChars).toBe(32_000);
        expect(firstPage.messages?.[0]).toMatchObject({
            seq: 0,
            totalChars: 40_000,
            charOffset: 0,
            truncated: true,
            nextCharOffset: 32_000,
        });
        expect(firstPage.quotedData).toContain('happy subsession read sub-long-offline --seq 0 --char-offset 32000');

        const secondPage = await parent.subsessionRead({
            subsessionId: 'sub-long-offline',
            seq: 0,
            charOffset: 32_000,
            includeMessages: true,
        });
        expect(secondPage.totalReturnedChars).toBe(8_000);
        expect(secondPage.messages?.[0]).toMatchObject({
            seq: 0,
            totalChars: 40_000,
            charOffset: 32_000,
            truncated: false,
        });
        expect(`${firstPage.messages?.[0].text}${secondPage.messages?.[0].text}`).toBe(longOutput);
    });

    it('inherits parent agent and qoderBuild when --agent is omitted in peerCreateSession and subsessionCreate', async () => {
        const { openPeerPayload, sealPeerPayload } = await import('@/cli/sessionPeer');
        const capturedSpawns: any[] = [];

        emitWithAck.mockImplementation(async (event: string, payload: any) => {
            if (event !== 'rpc-call') return { ok: true };
            if (payload.method === 'm-1:session-peer-spawn') {
                const opened = openPeerPayload<any>(payload.params, key, { purpose: 'session-peer-spawn' });
                capturedSpawns.push(opened);
                return {
                    ok: true,
                    result: sealPeerPayload({
                        v: 1,
                        purpose: 'session-peer-response',
                        ok: true,
                        sessionId: `spawned-${capturedSpawns.length}`,
                        machineId: 'm-1',
                        directory: '/workspace',
                    }, key),
                };
            }
            if (payload.method.endsWith(':session-peer-send')) {
                const targetId = payload.method.split(':')[0];
                return {
                    ok: true,
                    result: sealPeerPayload({
                        v: 1,
                        purpose: 'session-peer-response',
                        ok: true,
                        accepted: true,
                        sessionId: targetId,
                        chainId: 'chain-1',
                        depth: 1,
                        maxDepth: 6,
                    }, key),
                };
            }
            return { ok: false, error: 'unexpected' };
        });

        // 1. Parent is antigravity -> omitting agent passes agent='antigravity' to daemon
        const agyParent = createClient('dataKey');
        (agyParent as any).metadata = {
            ...(agyParent as any).metadata,
            flavor: 'antigravity',
            machineId: 'm-1',
            path: '/workspace',
        };
        const agySub = await agyParent.subsessionCreate([{ prompt: 'Investigate bug' }]);
        expect(agySub.subsessions[0].agent).toBe('antigravity');
        expect(capturedSpawns[0]).toMatchObject({ agent: 'antigravity' });
        expect(capturedSpawns[0].qoderBuild).toBeUndefined();

        // 2. Parent is qoder (qoderBuild='cn') -> omitting agent passes agent='qoder', qoderBuild='cn' and reports agent='qodercn'
        const qcnParent = createClient('dataKey');
        (qcnParent as any).metadata = {
            ...(qcnParent as any).metadata,
            flavor: 'qoder',
            qoderBuild: 'cn',
            machineId: 'm-1',
            path: '/workspace',
        };
        const qcnSub = await qcnParent.subsessionCreate([{ prompt: 'Check CN build' }]);
        expect(qcnSub.subsessions[0].agent).toBe('qodercn');
        expect(capturedSpawns[1]).toMatchObject({ agent: 'qoder', qoderBuild: 'cn' });

        // 3. Explicit agent='codex' on a Qoder CN parent must NOT leak qoderBuild='cn'
        await qcnParent.peerCreateSession({ agent: 'codex' });
        expect(capturedSpawns[2]).toMatchObject({ agent: 'codex' });
        expect(capturedSpawns[2].qoderBuild).toBeUndefined();

        // 4. Explicit agent='qodercn' normalizes consistently to agent='qoder', qoderBuild='cn'
        await agyParent.peerCreateSession({ agent: 'qodercn' });
        expect(capturedSpawns[3]).toMatchObject({ agent: 'qoder', qoderBuild: 'cn' });

        // 5. Offline resume with unknown agent leaves req.agent undefined so daemon can resolve from local binding
        await agyParent.peerCreateSession({ resumeSubsessionId: 'sub-old-unknown' });
        expect(capturedSpawns[4].agent).toBeUndefined();
    });

    it('emits title-changed on remote metadata rename, supports renameSessionTitle, and resets seed on /clear when unpinned', async () => {
        const prevTitleEnv = process.env.HAPPY_SESSION_TITLE;
        const prevPinnedEnv = process.env.HAPPY_SESSION_TITLE_PINNED;
        delete process.env.HAPPY_SESSION_TITLE;
        delete process.env.HAPPY_SESSION_TITLE_PINNED;
        try {
            const key = new Uint8Array(32).fill(7);
            let serverVersion = 0;
            const mockSocket: any = {
                connect: vi.fn(),
                on: vi.fn(),
                off: vi.fn(),
                disconnect: vi.fn(),
                emit: vi.fn(),
                emitWithAck: vi.fn(async (_event: string, payload: any) => {
                    serverVersion += 1;
                    return { result: 'success', version: serverVersion, metadata: payload.metadata };
                }),
            };
            mockIo.mockReturnValue(mockSocket);

            const client = new ApiSessionClient('tok', {
                id: 'sess-title-test',
                seq: 0,
                metadata: {
                    path: '/tmp',
                    host: 'localhost',
                    homeDir: '/home/user',
                    happyHomeDir: '/home/user/.happy-next',
                    happyLibDir: '/home/user/.happy/lib',
                    happyToolsDir: '/home/user/.happy/tools',
                },
                metadataVersion: 0,
                agentState: null,
                agentStateVersion: 0,
                encryptionKey: key,
                encryptionVariant: 'legacy' as const,
            }, async () => key);

            const titleEvents: Array<{ title: string; pinned: boolean; source: string }> = [];
            client.on('title-changed', (evt) => titleEvents.push(evt));

            // First prompt seeds initial title
            (client as any).maybeSetInitialTitleFromUserText('First topic message');
            await new Promise((r) => setTimeout(r, 20));
            expect(client.getMetadataSnapshot()?.summary?.text).toBe('First topic message');

            // /clear resets seed on unpinned session so next non-slash message refreshes seed
            client.resetInitialTitleSeed();
            (client as any).maybeSetInitialTitleFromUserText('/clear');
            (client as any).maybeSetInitialTitleFromUserText('Second topic after clear');
            await new Promise((r) => setTimeout(r, 20));
            expect(client.getMetadataSnapshot()?.summary?.text).toBe('Second topic after clear');

            // CLI renameSessionTitle updates metadata, pins by default, and emits title-changed
            const renamed = await client.renameSessionTitle('CLI Explicit Title');
            expect(renamed).toEqual({ title: 'CLI Explicit Title', pinned: true });
            expect(client.isTitlePinned).toBe(true);
            expect(titleEvents).toContainEqual({ title: 'CLI Explicit Title', pinned: true, source: 'cli' });

            // Once pinned, /clear reset must NOT allow overwriting the title
            client.resetInitialTitleSeed();
            (client as any).maybeSetInitialTitleFromUserText('Should not overwrite pinned');
            await new Promise((r) => setTimeout(r, 20));
            expect(client.getMetadataSnapshot()?.summary?.text).toBe('CLI Explicit Title');

            // Remote server metadata update emits title-changed with source 'remote'
            const updatedMeta = {
                ...client.getMetadataSnapshot(),
                summary: { text: 'App Renamed Title', updatedAt: Date.now() },
                summaryPinned: true,
            };
            const encoded = encryptionModule.encodeBase64(encryptionModule.encrypt(key, 'legacy', updatedMeta));
            (client as any).adoptServerMetadata(encoded, serverVersion + 1);
            expect(titleEvents).toContainEqual({ title: 'App Renamed Title', pinned: true, source: 'remote' });
        } finally {
            if (prevTitleEnv === undefined) delete process.env.HAPPY_SESSION_TITLE;
            else process.env.HAPPY_SESSION_TITLE = prevTitleEnv;
            if (prevPinnedEnv === undefined) delete process.env.HAPPY_SESSION_TITLE_PINNED;
            else process.env.HAPPY_SESSION_TITLE_PINNED = prevPinnedEnv;
        }
    });

    it('rejects immediately on updateMetadataAndWait error, bounds version-mismatch retries, and always releases metadataLock', async () => {
        const key = new Uint8Array(32).fill(9);
        let serverVersion = 0;
        const handlers = new Map<string, (...args: any[]) => void>();
        const emitWithAckMock = vi.fn();
        const mockSocket: any = {
            connect: vi.fn(),
            on: vi.fn((event: string, fn: (...args: any[]) => void) => handlers.set(event, fn)),
            off: vi.fn(),
            disconnect: vi.fn(),
            emit: vi.fn(),
            emitWithAck: emitWithAckMock,
        };
        mockIo.mockReturnValue(mockSocket);

        const client = new ApiSessionClient('tok', {
            id: 'sess-lock-test',
            seq: 0,
            metadata: {
                path: '/tmp',
                host: 'localhost',
                homeDir: '/home/user',
                happyHomeDir: '/home/user/.happy-next',
                happyLibDir: '/home/user/.happy/lib',
                happyToolsDir: '/home/user/.happy/tools',
            },
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            encryptionKey: key,
            encryptionVariant: 'legacy' as const,
        }, async () => key);

        const syncSpy = vi.spyOn(client as any, 'syncOwnPeerDirectoryEntry').mockResolvedValue(undefined);

        // 1. Hard server error rejects immediately without retrying and releases metadataLock
        emitWithAckMock.mockResolvedValueOnce({ result: 'error' });
        await expect(
            client.updateMetadataAndWait((m) => ({ ...m, name: 'attempt-1' })),
        ).rejects.toThrow('Failed to update session metadata');
        expect(emitWithAckMock).toHaveBeenCalledTimes(1);

        // Subsequent updateMetadataAndWait acquires metadataLock cleanly and succeeds (and syncs peer directory)
        emitWithAckMock.mockImplementationOnce(async (_event: string, payload: any) => {
            serverVersion += 1;
            return { result: 'success', version: serverVersion, metadata: payload.metadata };
        });
        await client.updateMetadataAndWait((m) => ({ ...m, name: 'recovered' }));
        expect(client.getMetadataSnapshot()?.name).toBe('recovered');
        expect(syncSpy).toHaveBeenCalledTimes(1);

        // 2. Persistent version-mismatch is bounded to 5 attempts and releases metadataLock cleanly
        emitWithAckMock.mockClear();
        emitWithAckMock.mockImplementation(async () => {
            serverVersion += 1;
            const serverMeta = { ...client.getMetadataSnapshot(), name: `server-v${serverVersion}` };
            return {
                result: 'version-mismatch',
                version: serverVersion,
                metadata: encryptionModule.encodeBase64(encryptionModule.encrypt(key, 'legacy', serverMeta)),
            };
        });
        await expect(
            client.updateMetadataAndWait((m) => ({ ...m, name: 'always-conflicts' })),
        ).rejects.toThrow('Metadata version mismatch');
        expect(emitWithAckMock).toHaveBeenCalledTimes(5);

        // Lock must still be released after exceeding max mismatch retries
        emitWithAckMock.mockReset();
        emitWithAckMock.mockImplementationOnce(async (_event: string, payload: any) => {
            serverVersion += 1;
            return { result: 'success', version: serverVersion, metadata: payload.metadata };
        });
        await client.updateMetadataAndWait((m) => ({ ...m, name: 'after-mismatch-exhaustion' }));
        expect(client.getMetadataSnapshot()?.name).toBe('after-mismatch-exhaustion');
        expect(syncSpy).toHaveBeenCalledTimes(2);
    });

    it('suppresses false remote title-changed on update-session echo before emitWithAck while preserving genuine remote renames', async () => {
        const prevTitleEnv = process.env.HAPPY_SESSION_TITLE;
        const prevPinnedEnv = process.env.HAPPY_SESSION_TITLE_PINNED;
        delete process.env.HAPPY_SESSION_TITLE;
        delete process.env.HAPPY_SESSION_TITLE_PINNED;
        try {
            const key = new Uint8Array(32).fill(11);
            let serverVersion = 0;
            const socketHandlers = new Map<string, (...args: any[]) => void>();

            const mockSocket: any = {
                connect: vi.fn(),
                on: vi.fn((event: string, fn: (...args: any[]) => void) => socketHandlers.set(event, fn)),
                off: vi.fn(),
                disconnect: vi.fn(),
                emit: vi.fn(),
                emitWithAck: vi.fn(async (event: string, payload: any) => {
                    if (event !== 'update-metadata') return { result: 'success' };
                    const updateHandler = socketHandlers.get('update');
                    serverVersion += 1;
                    // Real server behavior: broadcast update-session with version = expectedVersion + 1 BEFORE ack resolves
                    updateHandler?.({
                        body: {
                            t: 'update-session',
                            id: 'sess-echo-test',
                            metadata: { value: payload.metadata, version: serverVersion },
                        },
                    });
                    return { result: 'success', version: serverVersion, metadata: payload.metadata };
                }),
            };
            mockIo.mockReturnValue(mockSocket);

            const client = new ApiSessionClient('tok', {
                id: 'sess-echo-test',
                seq: 0,
                metadata: {
                    path: '/tmp',
                    host: 'localhost',
                    homeDir: '/home/user',
                    happyHomeDir: '/home/user/.happy-next',
                    happyLibDir: '/home/user/.happy/lib',
                    happyToolsDir: '/home/user/.happy/tools',
                },
                metadataVersion: 0,
                agentState: null,
                agentStateVersion: 0,
                encryptionKey: key,
                encryptionVariant: 'legacy' as const,
            }, async () => key);

            const syncSpy = vi.spyOn(client as any, 'syncOwnPeerDirectoryEntry').mockResolvedValue(undefined);
            const titleEvents: Array<{ title: string; pinned: boolean; source: string }> = [];
            client.on('title-changed', (evt) => titleEvents.push(evt));

            // 1. maybeSetInitialTitleFromUserText with pre-ack update-session echo must NOT emit title-changed (remote)
            (client as any).maybeSetInitialTitleFromUserText('Initial seeded topic');
            await vi.waitFor(() => {
                expect(client.getMetadataSnapshot()?.summary?.text).toBe('Initial seeded topic');
            });
            expect(titleEvents).toEqual([]);

            // 2. renameSessionTitle with pre-ack update-session echo must emit title-changed ONLY ONCE (source: 'cli')
            await client.renameSessionTitle('CLI Echo Safe Title');
            expect(titleEvents).toEqual([
                { title: 'CLI Echo Safe Title', pinned: true, source: 'cli' },
            ]);
            expect(syncSpy).toHaveBeenCalled();

            // 3. Genuine remote rename from App (not matching an in-flight local update) STILL emits source: 'remote'
            titleEvents.length = 0;
            const syncCallsBeforeRemote = syncSpy.mock.calls.length;
            serverVersion += 1;
            const remoteMeta = {
                ...client.getMetadataSnapshot(),
                summary: { text: 'App Genuine Rename', updatedAt: Date.now() },
                summaryPinned: true,
            };
            const remoteEncoded = encryptionModule.encodeBase64(encryptionModule.encrypt(key, 'legacy', remoteMeta));
            socketHandlers.get('update')?.({
                body: {
                    t: 'update-session',
                    id: 'sess-echo-test',
                    metadata: { value: remoteEncoded, version: serverVersion },
                },
            });
            expect(titleEvents).toEqual([
                { title: 'App Genuine Rename', pinned: true, source: 'remote' },
            ]);
            expect(syncSpy.mock.calls.length).toBeGreaterThan(syncCallsBeforeRemote);
        } finally {
            if (prevTitleEnv === undefined) delete process.env.HAPPY_SESSION_TITLE;
            else process.env.HAPPY_SESSION_TITLE = prevTitleEnv;
            if (prevPinnedEnv === undefined) delete process.env.HAPPY_SESSION_TITLE_PINNED;
            else process.env.HAPPY_SESSION_TITLE_PINNED = prevPinnedEnv;
        }
    });

    it('defaults subsessions to muted and regular sessions to unmuted, and supports toggling mute locally and via peer control RPC', async () => {
        const { openPeerPayload, sealPeerPayload } = await import('@/cli/sessionPeer');
        const capturedSpawnReqs: any[] = [];

        mockIo.mockReturnValue({
            connect: vi.fn(),
            on: vi.fn(),
            off: vi.fn(),
            close: vi.fn(),
            disconnect: vi.fn(),
            emit: vi.fn(),
            emitWithAck,
            connected: true,
            volatile: { emit: vi.fn() },
            timeout: vi.fn(() => ({ emitWithAck })),
        });

        emitWithAck.mockImplementation(async (event: string, payload: any) => {
            if (event === 'update-metadata') {
                return { result: 'success', version: (payload.expectedVersion ?? 0) + 1, metadata: payload.metadata };
            }
            if (event === 'rpc-call' && payload.method === 'm-1:session-peer-spawn') {
                const req = openPeerPayload<any>(payload.params, key, { purpose: 'session-peer-spawn' });
                capturedSpawnReqs.push(req);
                return {
                    ok: true,
                    result: sealPeerPayload({
                        v: 1,
                        purpose: 'session-peer-response',
                        ok: true,
                        sessionId: `spawned-${capturedSpawnReqs.length}`,
                        machineId: 'm-1',
                        directory: '/repo',
                    }, key),
                };
            }
            if (event === 'rpc-call' && payload.method === 'target-sub:session-peer-control') {
                const req = openPeerPayload<any>(payload.params, key, {
                    purpose: 'session-peer-control',
                    targetSessionId: 'target-sub',
                });
                expect(req.action).toBe('mute');
                expect(req.muted).toBe(false);
                return {
                    ok: true,
                    result: sealPeerPayload({
                        v: 1,
                        purpose: 'session-peer-response',
                        ok: true,
                        sessionId: 'target-sub',
                        action: 'mute',
                        notificationsMuted: false,
                    }, key),
                };
            }
            return { ok: true };
        });

        const rootClient = createClient('dataKey');
        expect(rootClient.isNotificationsMuted()).toBe(false);

        const mutedAfterToggle = await rootClient.setNotificationsMuted(true);
        expect(mutedAfterToggle).toBe(true);
        expect(rootClient.isNotificationsMuted()).toBe(true);

        const peerDefault = await rootClient.peerCreateSession({ machineId: 'm-1', directory: '/repo' });
        expect(peerDefault.notificationsMuted).toBe(false);
        expect(capturedSpawnReqs[0].notificationsMuted).toBeUndefined();

        const peerMuted = await rootClient.peerCreateSession({ machineId: 'm-1', directory: '/repo', notificationsMuted: true });
        expect(peerMuted.notificationsMuted).toBe(true);
        expect(capturedSpawnReqs[1].notificationsMuted).toBe(true);

        const subRes = await rootClient.peerSetNotificationsMuted('target-sub', false, { asParent: true });
        expect(subRes).toEqual({ sessionId: 'target-sub', notificationsMuted: false });

        const subClient = new ApiSessionClient('fake-token', {
            id: 'sub-mute-test',
            seq: 0,
            metadata: {
                path: '/repo',
                host: 'h',
                machineId: 'm-1',
                subsession: { parentSessionId: 'parent-1', depth: 1, autoCallback: true },
            },
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            encryptionKey: key,
            encryptionVariant: 'dataKey',
        } as any, async () => key);
        expect(subClient.isNotificationsMuted()).toBe(true);
        await subClient.setNotificationsMuted(false);
        expect(subClient.isNotificationsMuted()).toBe(false);
    });

    it('skips session-peer-info RPC for hibernated sessions in peerListSessions and subsessionList', async () => {
        const rpcMethods: string[] = [];
        const { sealPeerPayload } = await import('@/cli/sessionPeer');
        emitWithAck.mockImplementation(async (event: string, payload: any) => {
            if (event === 'rpc-call') {
                rpcMethods.push(payload.method);
                if (payload.method === 'sess-live:session-peer-info') {
                    return {
                        ok: true,
                        result: sealPeerPayload({
                            v: 1,
                            purpose: 'session-peer-response',
                            info: {
                                sessionId: 'sess-live',
                                peerPrivate: false,
                                title: 'Live Session',
                                flavor: 'deepseek',
                                machineId: 'm-1',
                                host: 'ajax001',
                                path: '/repo',
                                active: true,
                                busy: false,
                                busyReason: null,
                            },
                        }, key),
                    };
                }
            }
            return { ok: true };
        });

        const get = vi.spyOn(axios, 'get').mockImplementation(async (url: string) => {
            if (url.endsWith('/v1/sessions')) {
                return {
                    data: {
                        sessions: [
                            {
                                id: 'sess-hibernated',
                                active: true,
                                hibernated: true,
                                hibernatedAt: 1700000000000,
                                updatedAt: 2000,
                                lastMessageAt: 1500,
                                metadata: sealMeta({
                                    path: '/repo/hibernated',
                                    host: 'ajax001',
                                    machineId: 'm-1',
                                    flavor: 'deepseek',
                                    summary: { text: 'Hibernated Session', updatedAt: 1500 },
                                }),
                                agentState: null,
                            },
                            {
                                id: 'sess-live',
                                active: true,
                                hibernated: false,
                                hibernatedAt: null,
                                updatedAt: 1000,
                                lastMessageAt: 900,
                                metadata: sealMeta({ path: '/repo', host: 'ajax001', machineId: 'm-1', flavor: 'deepseek' }),
                                agentState: null,
                            },
                        ],
                    },
                };
            }
            if (url.includes('/subsessions')) {
                return {
                    data: {
                        ok: true,
                        data: {
                            subsessions: [
                                {
                                    id: 'sub-hibernated',
                                    parentSessionId: 'sess-1',
                                    depth: 1,
                                    batchId: 'b-1',
                                    status: 'completed',
                                    active: true,
                                    hibernated: true,
                                    createdAt: 1000,
                                    updatedAt: 2000,
                                    lastMessageAt: 1500,
                                    metadata: sealMeta({ path: '/repo/sub', host: 'ajax001', machineId: 'm-1', flavor: 'deepseek' }),
                                    agentState: null,
                                    sealedSummary: null,
                                    lastEndedAt: 1500,
                                },
                            ],
                        },
                    },
                };
            }
            return { data: {} };
        });

        const client = createClient('legacy');
        const listed = await client.peerListSessions({ peersOnly: true });
        expect(get).toHaveBeenCalled();
        expect(rpcMethods).toEqual(['sess-live:session-peer-info']);
        expect(listed.sessions).toHaveLength(2);
        const hib = listed.sessions.find((s) => s.sessionId === 'sess-hibernated');
        expect(hib).toMatchObject({
            sessionId: 'sess-hibernated',
            active: true,
            hibernated: true,
            onlinePeer: true,
            busy: false,
            busyReason: null,
            title: 'Hibernated Session',
            flavor: 'deepseek',
            machineId: 'm-1',
        });

        rpcMethods.length = 0;
        const subs = await client.subsessionList({});
        expect(rpcMethods).toEqual([]);
        expect(subs.subsessions).toHaveLength(1);
        expect(subs.subsessions[0].sessionId).toBe('sub-hibernated');
    });

    it('forwards modelMode in SESSION_PEER_SPAWN_RPC and persists metadata.modelMode on handleSessionPeerSend', async () => {
        const { openPeerPayload, sealPeerPayload } = await import('@/cli/sessionPeer');
        const capturedSpawnReqs: any[] = [];
        emitWithAck.mockImplementation(async (event: string, payload: any) => {
            if (event === 'rpc-call' && payload.method === 'm-1:session-peer-spawn') {
                capturedSpawnReqs.push(openPeerPayload(payload.params, key, {
                    purpose: 'session-peer-spawn',
                    targetMachineId: 'm-1',
                }));
                return {
                    ok: true,
                    result: sealPeerPayload({
                        v: 1,
                        purpose: 'session-peer-response',
                        ok: true,
                        sessionId: 'peer-with-model',
                        machineId: 'm-1',
                        directory: '/repo',
                    }, key),
                };
            }
            if (event === 'update-metadata') {
                return { result: 'success', version: payload.expectedVersion + 1, metadata: payload.metadata };
            }
            return { ok: true };
        });

        const client = createClient('dataKey');
        await client.peerCreateSession({
            machineId: 'm-1',
            directory: '/repo',
            agent: 'claude',
            modelMode: '  claude-opus-4-6:high  ',
        });
        expect(capturedSpawnReqs).toHaveLength(1);
        expect(capturedSpawnReqs[0].modelMode).toBe('claude-opus-4-6:high');

        mockIo.mockReturnValue({
            connect: vi.fn(),
            on: vi.fn(),
            off: vi.fn(),
            close: vi.fn(),
            disconnect: vi.fn(),
            emit: vi.fn(),
            emitWithAck,
            connected: true,
            volatile: { emit: vi.fn() },
            timeout: vi.fn(() => ({ emitWithAck })),
        });

        const targetClient = new ApiSessionClient('fake-token', {
            id: 'peer-with-model',
            seq: 0,
            metadata: { path: '/repo', host: 'apang', machineId: 'm-1', flavor: 'claude' },
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            encryptionKey: key,
            encryptionVariant: 'dataKey',
        } as any, async () => key);

        const receivedMessages: any[] = [];
        targetClient.onUserMessage((msg) => {
            receivedMessages.push(msg);
        });

        const sealedSend = sealPeerPayload({
            v: 1,
            purpose: 'session-peer-send',
            targetSessionId: 'peer-with-model',
            fromSessionId: 'parent-1',
            message: 'Analyze this module',
            modelMode: 'claude-sonnet-4-6:medium',
            permissionMode: 'acceptEdits',
            chainId: 'chain-1',
            depth: 1,
            visited: ['parent-1', 'peer-with-model'],
            issuedAt: Date.now(),
        }, key);

        const sealedRes = await (targetClient as any).handleSessionPeerSend(sealedSend);
        await (targetClient as any).metadataLock.inLock(async () => {});
        const res = openPeerPayload<any>(sealedRes, key, { purpose: 'session-peer-response' });
        expect(res).toMatchObject({ ok: true, accepted: true });
        expect(targetClient.getMetadataSnapshot()?.modelMode).toBe('claude-sonnet-4-6:medium');
        expect(targetClient.getMetadataSnapshot()?.permissionMode).toBe('acceptEdits');
        expect(receivedMessages).toHaveLength(1);
        expect(receivedMessages[0].meta).toMatchObject({
            model: 'claude-sonnet-4-6',
            reasoningEffort: 'medium',
            permissionMode: 'acceptEdits',
        });
    });

    it('inherits parent modelMode in subsessionCreate when modelMode is omitted for the same agent only', async () => {
        const { openPeerPayload, sealPeerPayload } = await import('@/cli/sessionPeer');
        const capturedSpawnReqs: any[] = [];
        const capturedSendReqs: any[] = [];
        let spawnSeq = 0;

        emitWithAck.mockImplementation(async (event: string, payload: any) => {
            if (event === 'rpc-call' && payload.method === 'm-1:session-peer-spawn') {
                spawnSeq += 1;
                capturedSpawnReqs.push(openPeerPayload(payload.params, key, {
                    purpose: 'session-peer-spawn',
                    targetMachineId: 'm-1',
                }));
                return {
                    ok: true,
                    result: sealPeerPayload({
                        v: 1,
                        purpose: 'session-peer-response',
                        ok: true,
                        sessionId: `sub-inherit-${spawnSeq}`,
                        machineId: 'm-1',
                        directory: '/repo',
                    }, key),
                };
            }
            if (event === 'rpc-call' && payload.method.endsWith(':session-peer-send')) {
                const targetSessionId = payload.method.split(':')[0];
                capturedSendReqs.push(openPeerPayload(payload.params, key, {
                    purpose: 'session-peer-send',
                    targetSessionId,
                }));
                return {
                    ok: true,
                    result: sealPeerPayload({
                        v: 1,
                        purpose: 'session-peer-response',
                        ok: true,
                        accepted: true,
                        sessionId: targetSessionId,
                        chainId: 'chain-1',
                        depth: 1,
                        maxDepth: 6,
                    }, key),
                };
            }
            return { ok: true };
        });

        // 1. Antigravity parent with explicit metadata.modelMode
        const agyParent = new ApiSessionClient('fake-token', {
            id: 'parent-agy',
            seq: 0,
            metadata: {
                path: '/repo',
                host: 'apang',
                machineId: 'm-1',
                flavor: 'antigravity',
                modelMode: 'gemini-4-neon:high',
            },
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            encryptionKey: key,
            encryptionVariant: 'dataKey',
        } as any, async () => key);

        const batch = await agyParent.subsessionCreate([
            // Omitted agent + omitted model -> inherits gemini-4-neon:high
            { title: 'same-omitted', prompt: 'Audit A' },
            // Explicit same agent + omitted model -> inherits gemini-4-neon:high
            { title: 'same-explicit', agent: 'antigravity', prompt: 'Audit B' },
            // Different agent + omitted model -> does NOT inherit
            { title: 'diff-agent', agent: 'codex', prompt: 'Audit C' },
            // Same agent + explicit 'default' -> respects 'default'
            { title: 'explicit-default', modelMode: 'default', prompt: 'Audit D' },
            // Same agent + explicit model -> respects explicit model
            { title: 'explicit-model', modelMode: 'gemini-4-carbon:medium', prompt: 'Audit E' },
        ]);

        const byTitle = new Map(batch.subsessions.map((s) => [s.title, s]));
        expect(byTitle.get('same-omitted')?.modelMode).toBe('gemini-4-neon:high');
        expect(byTitle.get('same-explicit')?.modelMode).toBe('gemini-4-neon:high');
        expect(byTitle.get('diff-agent')?.modelMode).toBeUndefined();
        expect(byTitle.get('explicit-default')?.modelMode).toBe('default');
        expect(byTitle.get('explicit-model')?.modelMode).toBe('gemini-4-carbon:medium');

        const spawnByTitle = new Map(capturedSpawnReqs.map((r) => [r.sessionTitle, r]));
        expect(spawnByTitle.get('same-omitted')?.modelMode).toBe('gemini-4-neon:high');
        expect(spawnByTitle.get('same-explicit')?.modelMode).toBe('gemini-4-neon:high');
        expect(spawnByTitle.get('diff-agent')?.modelMode).toBeUndefined();
        expect(spawnByTitle.get('explicit-default')?.modelMode).toBe('default');
        expect(spawnByTitle.get('explicit-model')?.modelMode).toBe('gemini-4-carbon:medium');

        expect(capturedSendReqs.map((r) => r.modelMode).sort()).toEqual([
            undefined,
            'default',
            'gemini-4-carbon:medium',
            'gemini-4-neon:high',
            'gemini-4-neon:high',
        ].sort());

        // 2. Qoder CN parent inherits for qodercn / qoder(cn) but NOT for qoder(intl)
        const qcnParent = new ApiSessionClient('fake-token', {
            id: 'parent-qcn',
            seq: 0,
            metadata: {
                path: '/repo',
                host: 'apang',
                machineId: 'm-1',
                flavor: 'qoder',
                qoderBuild: 'cn',
                currentModelCode: 'qmodel_latest',
                currentThoughtLevelCode: 'high',
            },
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            encryptionKey: key,
            encryptionVariant: 'dataKey',
        } as any, async () => key);

        const qcnBatch = await qcnParent.subsessionCreate([
            { title: 'qcn-omitted', prompt: 'Check 1' },
            { title: 'qcn-explicit', agent: 'qodercn', prompt: 'Check 2' },
            { title: 'qoder-intl', agent: 'qoder', prompt: 'Check 3' },
        ]);
        const qcnByTitle = new Map(qcnBatch.subsessions.map((s) => [s.title, s]));
        expect(qcnByTitle.get('qcn-omitted')?.modelMode).toBe('qmodel_latest:high');
        expect(qcnByTitle.get('qcn-explicit')?.modelMode).toBe('qmodel_latest:high');
        expect(qcnByTitle.get('qoder-intl')?.modelMode).toBeUndefined();
    });
});

describe('ApiSessionClient inbox notice message anchoring', () => {
    let mockSocket: any;
    let mockSession: any;

    beforeEach(() => {
        mockSocket = {
            connected: true,
            connect: vi.fn(),
            on: vi.fn(),
            off: vi.fn(),
            emit: vi.fn(),
            disconnect: vi.fn(),
            close: vi.fn(),
            volatile: { emit: vi.fn() },
        };
        mockIo.mockReturnValue(mockSocket);
        mockSession = {
            id: 'notice-anchor-session',
            seq: 0,
            metadata: {
                path: '/tmp',
                host: 'localhost',
                homeDir: '/home/user',
                happyHomeDir: '/home/user/.happy-next',
                happyLibDir: '/home/user/.happy/lib',
                happyToolsDir: '/home/user/.happy/tools',
                name: 'Editorial Session',
            },
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            encryptionKey: new Uint8Array(32),
            encryptionVariant: 'legacy' as const,
        };
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('anchors initially to current message and upgrades to the turn final assistant reply when turn ends', async () => {
        let nextSeq = 10;
        const postCalls: Array<{ url: string; body: any }> = [];
        const patchCalls: Array<{ url: string; body: any }> = [];

        vi.spyOn(axios, 'post').mockImplementation(async (url: string, body: any) => {
            postCalls.push({ url, body });
            if (url.includes('/v3/sessions/') && url.endsWith('/messages')) {
                const messages = (body.messages as Array<{ localId: string }>).map((item) => {
                    const seq = nextSeq++;
                    return { id: `msg-${seq}`, seq, localId: item.localId, createdAt: 1700000000000 + seq };
                });
                return { data: { messages } } as any;
            }
            if (url.endsWith('/v1/feed/notice')) {
                return { data: { item: { id: 'notice-1', createdAt: 1700000005000 } } } as any;
            }
            return { data: {} } as any;
        });

        vi.spyOn(axios, 'patch').mockImplementation(async (url: string, body: any) => {
            patchCalls.push({ url, body });
            return { data: { ok: true, meta: body } } as any;
        });

        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32));
        client.keepAlive(true, 'remote');

        // Agent calls happy notify tool before writing its final reply
        client.sendAgentMessage('codex', {
            type: 'tool-call',
            callId: 'call-notify',
            id: 'call-notify',
            name: 'shell',
            input: { command: 'happy notify --message "Ready for review"' },
        });

        const sent = await client.sendInboxNotice({
            title: 'Draft Ready',
            message: 'Ready for review',
            push: false,
        });

        expect(sent.noticeId).toBe('notice-1');
        expect(sent.messageId).toBe('msg-10');
        expect(sent.messageSeq).toBe(10);
        const noticePost = postCalls.find((call) => call.url.endsWith('/v1/feed/notice'));
        expect(noticePost?.body.meta).toMatchObject({
            sessionId: 'notice-anchor-session',
            messageId: 'msg-10',
            messageSeq: 10,
        });
        expect(patchCalls).toHaveLength(0);

        // Agent now writes its final assistant reply in the same turn and goes idle
        client.sendAgentMessage('codex', {
            type: 'message',
            message: 'Here is the full review checklist for article #4.',
        });
        client.keepAlive(false, 'remote');

        // Wait for keepAlive idle drain + best-effort anchor PATCH
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(patchCalls).toHaveLength(1);
        expect(patchCalls[0].url).toContain('/v1/feed/notice-1/anchor');
        expect(patchCalls[0].body).toMatchObject({
            messageId: 'msg-11',
            messageSeq: 11,
        });
    });

    it('prefers recent turn assistant text before happy notify and skips redundant PATCH when no later reply arrives', async () => {
        let nextSeq = 20;
        const patchSpy = vi.spyOn(axios, 'patch').mockResolvedValue({ data: { ok: true } } as any);
        vi.spyOn(axios, 'post').mockImplementation(async (url: string, body: any) => {
            if (url.includes('/v3/sessions/') && url.endsWith('/messages')) {
                const messages = (body.messages as Array<{ localId: string }>).map((item) => {
                    const seq = nextSeq++;
                    return { id: `msg-${seq}`, seq, localId: item.localId, createdAt: 1700000000000 + seq };
                });
                return { data: { messages } } as any;
            }
            if (url.endsWith('/v1/feed/notice')) {
                return { data: { item: { id: 'notice-2', createdAt: 1700000006000 } } } as any;
            }
            return { data: {} } as any;
        });

        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32));
        client.keepAlive(true, 'remote');

        // Agent writes final reply first, then invokes happy notify
        client.sendAgentMessage('codex', {
            type: 'message',
            message: 'Article #4 draft is complete and checked.',
        });
        client.sendAgentMessage('codex', {
            type: 'tool-call',
            callId: 'call-notify-2',
            id: 'call-notify-2',
            name: 'shell',
            input: { command: 'happy notify --message "Done"' },
        });

        const sent = await client.sendInboxNotice({
            title: 'Done',
            message: 'Done',
            push: false,
        });

        // Initial anchor immediately selects the preceding assistant text (seq 20) instead of tool call (seq 21)
        expect(sent.messageId).toBe('msg-20');
        expect(sent.messageSeq).toBe(20);

        client.keepAlive(false, 'remote');
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(patchSpy).not.toHaveBeenCalled();
    });

    it('preserves explicit messageId/messageSeq without overwriting at turn end', async () => {
        let nextSeq = 30;
        const patchSpy = vi.spyOn(axios, 'patch').mockResolvedValue({ data: { ok: true } } as any);
        vi.spyOn(axios, 'post').mockImplementation(async (url: string, body: any) => {
            if (url.includes('/v3/sessions/') && url.endsWith('/messages')) {
                const messages = (body.messages as Array<{ localId: string }>).map((item) => {
                    const seq = nextSeq++;
                    return { id: `msg-${seq}`, seq, localId: item.localId, createdAt: 1700000000000 + seq };
                });
                return { data: { messages } } as any;
            }
            if (url.endsWith('/v1/feed/notice')) {
                return { data: { item: { id: 'notice-3', createdAt: 1700000007000 } } } as any;
            }
            return { data: {} } as any;
        });

        const client = new ApiSessionClient('fake-token', mockSession, async () => new Uint8Array(32));
        client.keepAlive(true, 'remote');

        const sent = await client.sendInboxNotice({
            title: 'Pinned',
            message: 'Jump to explicit target',
            messageId: 'custom-msg-5',
            messageSeq: 5,
            push: false,
        });

        expect(sent.messageId).toBe('custom-msg-5');
        expect(sent.messageSeq).toBe(5);

        client.sendAgentMessage('codex', {
            type: 'message',
            message: 'Follow-up text that should not overwrite explicit anchor.',
        });
        client.keepAlive(false, 'remote');
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(patchSpy).not.toHaveBeenCalled();
    });
});

describe('ApiSessionClient subsession approval callbacks', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('reports awaiting_approval once per pending request and still reports completed when the turn finishes', async () => {
        const accountKey = new Uint8Array(32).fill(7);
        const reports: Array<{ status: string; sealedSummary?: string; endedAt: string }> = [];
        let stateVersion = 0;
        let metadataVersion = 0;

        mockIo.mockReturnValue({
            connect: vi.fn(),
            off: vi.fn(),
            close: vi.fn(),
            disconnect: vi.fn(),
            emit: vi.fn(),
            on: vi.fn(),
            connected: true,
            volatile: { emit: vi.fn() },
            emitWithAck: vi.fn(async (event: string, payload: any) => {
                if (event === 'update-state') {
                    stateVersion += 1;
                    return { result: 'success', version: stateVersion, agentState: payload.agentState };
                }
                if (event === 'update-metadata') {
                    metadataVersion += 1;
                    return { result: 'success', version: metadataVersion, metadata: payload.metadata };
                }
                return { result: 'success' };
            }),
        });

        vi.spyOn(axios, 'post').mockImplementation(async (url: string, body: any) => {
            if (url.includes('/v1/subsessions/') && url.endsWith('/report')) {
                reports.push({
                    status: body.status,
                    sealedSummary: body.sealedSummary,
                    endedAt: body.endedAt,
                });
                return { data: { ok: true } } as any;
            }
            return { data: { ok: true, data: { callbacks: [] } } } as any;
        });

        const subsession = {
            id: 'sub-approval-1',
            seq: 0,
            metadata: {
                path: '/tmp',
                host: 'localhost',
                homeDir: '/home/user',
                happyHomeDir: '/home/user/.happy-next',
                happyLibDir: '/home/user/.happy/lib',
                happyToolsDir: '/home/user/.happy/tools',
                flavor: 'codex',
                name: 'Permission Test Subsession',
                subsession: {
                    parentSessionId: 'parent-1',
                    depth: 1,
                    autoCallback: true,
                    status: 'running',
                },
            },
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            encryptionKey: new Uint8Array(32).fill(3),
            encryptionVariant: 'legacy' as const,
        };

        const client = new ApiSessionClient('fake-token', subsession as any, async () => accountKey);
        vi.spyOn((client as any).sendSync, 'invalidateAndAwait').mockResolvedValue(undefined);
        vi.spyOn(client as any, 'pushOutbox').mockImplementation(() => {});

        client.keepAlive(true, 'remote');
        client.updateAgentState((current) => ({
            ...current,
            requests: {
                'req-1': {
                    tool: 'Bash',
                    arguments: { command: 'touch /tmp/hello.txt' },
                    createdAt: Date.now(),
                },
            },
        }));
        // Unrelated agentState update while req-1 is still pending must not duplicate awaiting_approval
        client.updateAgentState((current) => ({
            ...current,
            controlledByUser: false,
        }));

        await (client as any).agentStateLock.inLock(async () => {});
        await (client as any).subsessionReportQueue;

        expect(reports).toHaveLength(1);
        expect(reports[0].status).toBe('awaiting_approval');
        const openedApproval = openSubsessionSummary(reports[0].sealedSummary, accountKey);
        expect(openedApproval?.pendingApproval).toEqual({
            requestId: 'req-1',
            toolName: 'Bash',
            summary: 'touch /tmp/hello.txt',
        });

        // Approve request -> clear requests -> finish turn
        client.updateAgentState((current) => ({
            ...current,
            requests: {},
            completedRequests: {
                'req-1': {
                    tool: 'Bash',
                    status: 'approved',
                    createdAt: Date.now(),
                    completedAt: Date.now(),
                },
            },
        }));
        await (client as any).agentStateLock.inLock(async () => {});
        client.sendAgentMessage('codex', { type: 'message', message: 'All done.' });
        client.keepAlive(false, 'remote');
        await new Promise((resolve) => setTimeout(resolve, 30));
        await (client as any).subsessionReportQueue;

        expect(reports).toHaveLength(2);
        expect(reports[1].status).toBe('completed');
        expect(Date.parse(reports[1].endedAt)).toBeGreaterThan(Date.parse(reports[0].endedAt));
    });

    it('handles parent-only permission-decision and permission-mode peer control while rejecting interactive/cross-machine/non-parent requests', async () => {
        const accountKey = new Uint8Array(32).fill(11);
        let stateVersion = 0;
        let metadataVersion = 0;
        const permissionCalls: any[] = [];
        const modeCalls: any[] = [];

        mockIo.mockReturnValue({
            connect: vi.fn(),
            off: vi.fn(),
            close: vi.fn(),
            disconnect: vi.fn(),
            emit: vi.fn(),
            on: vi.fn(),
            connected: true,
            volatile: { emit: vi.fn() },
            emitWithAck: vi.fn(async (event: string, payload: any) => {
                if (event === 'update-state') {
                    stateVersion += 1;
                    return { result: 'success', version: stateVersion, agentState: payload.agentState };
                }
                if (event === 'update-metadata') {
                    metadataVersion += 1;
                    return { result: 'success', version: metadataVersion, metadata: payload.metadata };
                }
                return { result: 'success' };
            }),
        });

        vi.spyOn(axios, 'post').mockResolvedValue({ data: { ok: true, data: { callbacks: [] } } } as any);

        const subsession = {
            id: 'sub-ctrl-1',
            seq: 0,
            metadata: {
                path: '/tmp',
                host: 'localhost',
                homeDir: '/home/user',
                happyHomeDir: '/home/user/.happy-next',
                happyLibDir: '/home/user/.happy/lib',
                happyToolsDir: '/home/user/.happy/tools',
                flavor: 'codex',
                name: 'Control Target',
                subsession: {
                    parentSessionId: 'parent-1',
                    depth: 1,
                    autoCallback: true,
                    status: 'running',
                },
            },
            metadataVersion: 0,
            agentState: {
                requests: {
                    'req-bash': { tool: 'Bash', arguments: { command: 'echo ok' }, createdAt: 1000 },
                },
            },
            agentStateVersion: 1,
            encryptionKey: new Uint8Array(32).fill(4),
            encryptionVariant: 'legacy' as const,
        };

        const child = new ApiSessionClient('fake-token', subsession as any, async () => accountKey);
        child.rpcHandlerManager.registerHandler('permission', async (params: any) => {
            permissionCalls.push(params);
        });
        child.rpcHandlerManager.registerHandler('permission-mode-changed', async (params: any) => {
            modeCalls.push(params);
            return true;
        });

        const { openPeerPayload, sealPeerPayload } = await import('@/cli/sessionPeer');
        const callControl = async (payload: Record<string, unknown>) => {
            const sealed = sealPeerPayload({
                v: 1,
                purpose: 'session-peer-control',
                targetSessionId: 'sub-ctrl-1',
                issuedAt: Date.now(),
                ...payload,
            }, accountKey);
            const rawRes = await child.rpcHandlerManager.invokeLocal('session-peer-control', sealed);
            return openPeerPayload<any>(rawRes, accountKey, { purpose: 'session-peer-response' });
        };

        // 1. Non-parent session is forbidden (even if it claims asParent: true)
        const nonParentRes = await callControl({
            fromSessionId: 'stranger-session',
            asParent: true,
            action: 'permission-decision',
            decision: 'approved',
        });
        expect(nonParentRes).toMatchObject({ ok: false, code: 'forbidden' });
        expect(permissionCalls).toHaveLength(0);

        // 1b. Restarted parent successor with matching predecessorSessionId is accepted
        const successorModeRes = await callControl({
            fromSessionId: 'parent-1-restarted',
            predecessorSessionId: 'parent-1',
            action: 'permission-mode',
            mode: 'default',
        });
        expect(successorModeRes).toMatchObject({ ok: true, permissionMode: 'default' });
        modeCalls.length = 0;

        // 2. Direct parent single-approves pending Bash request (auto-resolving unique pending requestId)
        const approveRes = await callControl({
            fromSessionId: 'parent-1',
            action: 'permission-decision',
            decision: 'approved',
        });
        expect(approveRes).toMatchObject({
            ok: true,
            sessionId: 'sub-ctrl-1',
            requestId: 'req-bash',
            tool: 'Bash',
            decision: 'approved',
        });
        expect(permissionCalls).toEqual([{ id: 'req-bash', approved: true, decision: 'approved' }]);

        // 3. Interactive AskUserQuestion and CrossMachineApproval are hard-rejected even for parent
        (child as any).agentState = {
            requests: {
                'req-ask': { tool: 'AskUserQuestion', arguments: { questions: [] }, createdAt: 1001 },
                'req-xmachine': { tool: 'CrossMachineAuth', arguments: { summary: 'exec' }, createdAt: 1002 },
            },
        };
        const askRes = await callControl({
            fromSessionId: 'parent-1',
            action: 'permission-decision',
            decision: 'approved',
            requestId: 'req-ask',
        });
        expect(askRes).toMatchObject({ ok: false, code: 'interactive_request_requires_user' });

        const { CROSS_MACHINE_AUTH_TOOL_NAME } = await import('happy-wire');
        (child as any).agentState = {
            requests: {
                'req-xm': { tool: CROSS_MACHINE_AUTH_TOOL_NAME, arguments: { summary: 'exec' }, createdAt: 1003 },
            },
        };
        const xmRes = await callControl({
            fromSessionId: 'parent-1',
            action: 'permission-decision',
            decision: 'approved',
            requestId: 'req-xm',
        });
        expect(xmRes).toMatchObject({ ok: false, code: 'forbidden_cross_machine_approval' });

        // 4. Parent live-switches permission mode ('yolo' maps to Codex 'full-auto')
        const modeRes = await callControl({
            fromSessionId: 'parent-1',
            action: 'permission-mode',
            mode: 'yolo',
        });
        expect(modeRes).toMatchObject({
            ok: true,
            sessionId: 'sub-ctrl-1',
            action: 'permission-mode',
            permissionMode: 'full-auto',
        });
        expect(modeCalls).toEqual([{ mode: 'full-auto' }]);
        expect((child as any).lastObservedPermissionMode).toBe('full-auto');
    });

    it('keeps metadata subsession status as running when server defers completed outcome while child work is pending', async () => {
        const accountKey = new Uint8Array(32).fill(15);
        let metadataVersion = 0;
        let reportCount = 0;

        mockIo.mockReturnValue({
            connect: vi.fn(),
            off: vi.fn(),
            close: vi.fn(),
            disconnect: vi.fn(),
            emit: vi.fn(),
            on: vi.fn(),
            connected: true,
            volatile: { emit: vi.fn() },
            emitWithAck: vi.fn(async (event: string, payload: any) => {
                if (event === 'update-metadata') {
                    metadataVersion += 1;
                    return { result: 'success', version: metadataVersion, metadata: payload.metadata };
                }
                return { result: 'success' };
            }),
        });

        vi.spyOn(axios, 'post').mockImplementation(async (url: string) => {
            if (url.includes('/v1/subsessions/') && url.endsWith('/report')) {
                reportCount += 1;
                if (reportCount === 1) {
                    return { data: { ok: true, data: { status: 'running', deferred: true } } } as any;
                }
                return { data: { ok: true, data: { status: 'completed' } } } as any;
            }
            return { data: { ok: true, data: { callbacks: [] } } } as any;
        });

        const subsession = {
            id: 'sub-defer-1',
            seq: 0,
            metadata: {
                path: '/tmp',
                host: 'localhost',
                homeDir: '/home/user',
                happyHomeDir: '/home/user/.happy-next',
                happyLibDir: '/home/user/.happy/lib',
                happyToolsDir: '/home/user/.happy/tools',
                flavor: 'codex',
                name: 'Middle Orchestrator',
                subsession: {
                    parentSessionId: 'parent-1',
                    depth: 1,
                    autoCallback: true,
                    status: 'running',
                },
            },
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            encryptionKey: new Uint8Array(32).fill(5),
            encryptionVariant: 'legacy' as const,
        };

        const client = new ApiSessionClient('fake-token', subsession as any, async () => accountKey);
        vi.spyOn((client as any).sendSync, 'invalidateAndAwait').mockResolvedValue(undefined);
        vi.spyOn(client as any, 'pushOutbox').mockImplementation(() => {});

        // Turn 1: deferred by server -> metadata stays running
        client.keepAlive(true, 'remote');
        client.sendAgentMessage('codex', { type: 'message', message: 'Waiting for grandchild.' });
        client.keepAlive(false, 'remote');
        await new Promise((resolve) => setTimeout(resolve, 30));
        await (client as any).subsessionReportQueue;
        await (client as any).metadataLock.inLock(async () => {});

        expect(reportCount).toBe(1);
        expect(client.getMetadataSnapshot()?.subsession?.status).toBe('running');

        // Turn 2: not deferred -> metadata transitions to completed
        client.keepAlive(true, 'remote');
        client.sendAgentMessage('codex', { type: 'message', message: 'Final summary.' });
        client.keepAlive(false, 'remote');
        await new Promise((resolve) => setTimeout(resolve, 30));
        await (client as any).subsessionReportQueue;
        await (client as any).metadataLock.inLock(async () => {});

        expect(reportCount).toBe(2);
        expect(client.getMetadataSnapshot()?.subsession?.status).toBe('completed');
    });

    it('atomically rejects archiving when active descendants exist (without archiving settled ones), auto-archives settled descendants when none are active, and supports --cascade and --parent-only', async () => {
        const accountKey = new Uint8Array(32).fill(19);
        const archivedIds: string[] = [];
        const { sealPeerPayload } = await import('@/cli/sessionPeer');

        const emitWithAck = vi.fn(async (_event: string, payload: any) => {
            const targetId = String(payload.method).split(':')[0];
            archivedIds.push(targetId);
            return {
                ok: true,
                result: sealPeerPayload({
                    v: 1,
                    purpose: 'session-peer-response',
                    ok: true,
                    sessionId: targetId,
                    action: 'archive',
                    status: 'archived',
                }, accountKey),
            };
        });

        mockIo.mockReturnValue({
            connect: vi.fn(),
            off: vi.fn(),
            close: vi.fn(),
            disconnect: vi.fn(),
            emit: vi.fn(),
            on: vi.fn(),
            connected: true,
            volatile: { emit: vi.fn() },
            timeout: vi.fn(() => ({ emitWithAck })),
        });

        vi.spyOn(axios, 'post').mockResolvedValue({ data: { ok: true } } as any);

        const tree: Record<string, Array<{ id: string; parentSessionId: string; active: boolean; status: string }>> = {
            'child-1': [
                { id: 'gc-running', parentSessionId: 'child-1', active: true, status: 'running' },
                { id: 'gc-done', parentSessionId: 'child-1', active: true, status: 'completed' },
            ],
            'gc-running': [],
            'gc-done': [],
        };

        vi.spyOn(axios, 'get').mockImplementation(async (url: string, config?: any) => {
            if (url.endsWith('/v1/subsessions')) {
                const parentId = config?.params?.parentSessionId;
                return { data: { ok: true, data: { subsessions: tree[parentId] ?? [] } } } as any;
            }
            return { data: {} } as any;
        });

        const client = new ApiSessionClient('fake-token', {
            id: 'root-1',
            seq: 0,
            metadata: { path: '/repo', host: 'apang', machineId: 'm-1' },
            metadataVersion: 0,
            agentState: null,
            agentStateVersion: 0,
            encryptionKey: accountKey,
            encryptionVariant: 'legacy',
        } as any, async () => accountKey);

        // 1. Default policy with 1 running + 1 completed grandchild -> fails atomically, archives NOTHING!
        await expect(client.subsessionControl('child-1', 'archive')).rejects.toMatchObject({
            code: 'has_active_subsessions',
            details: expect.objectContaining({
                sessionId: 'child-1',
                activeSubsessions: [{ sessionId: 'gc-running', parentSessionId: 'child-1', status: 'running' }],
                settledSubsessions: [{ sessionId: 'gc-done', parentSessionId: 'child-1', status: 'completed' }],
            }),
        });
        expect(archivedIds).toEqual([]);

        // 2. --parent-only archives ONLY child-1, leaves both grandchildren untouched
        const parentOnlyRes = await client.subsessionControl('child-1', 'archive', { archivePolicy: 'parent-only' });
        expect(parentOnlyRes).toEqual({
            ok: true,
            sessionId: 'child-1',
            action: 'archive',
            status: 'archived',
        });
        expect(archivedIds).toEqual(['child-1']);
        archivedIds.length = 0;

        // 3. --cascade archives BOTH grandchildren first, then child-1
        const cascadeRes = await client.subsessionControl('child-1', 'archive', { archivePolicy: 'cascade' });
        expect(cascadeRes).toMatchObject({
            ok: true,
            sessionId: 'child-1',
            action: 'archive',
            status: 'archived',
            archivedSubsessions: [
                { sessionId: 'gc-running', status: 'archived' },
                { sessionId: 'gc-done', status: 'archived' },
            ],
        });
        expect(archivedIds).toEqual(['gc-running', 'gc-done', 'child-1']);
        archivedIds.length = 0;

        // 4. Default policy when ALL descendants are settled (none running/awaiting_approval) -> auto-archives settled descendants + child-1
        tree['child-1'] = [
            { id: 'gc-done-1', parentSessionId: 'child-1', active: true, status: 'completed' },
            { id: 'gc-done-2', parentSessionId: 'child-1', active: false, status: 'stopped' },
        ];
        const settledRes = await client.subsessionControl('child-1', 'archive');
        expect(settledRes).toMatchObject({
            ok: true,
            sessionId: 'child-1',
            action: 'archive',
            status: 'archived',
            archivedSubsessions: [
                { sessionId: 'gc-done-1', status: 'archived' },
                { sessionId: 'gc-done-2', status: 'archived' },
            ],
        });
        expect(archivedIds).toEqual(['gc-done-1', 'gc-done-2', 'child-1']);
    });
});
