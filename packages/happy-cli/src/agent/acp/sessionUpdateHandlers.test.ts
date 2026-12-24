import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '../core';
import { AntigravityTransport } from '../factories/antigravity';
import { QoderTransport } from '../factories/qoder';
import { DefaultTransport } from '../transport';
import type { TransportHandler } from '../transport';
import {
  handleAgentMessageChunk,
  handleAgentThoughtChunk,
  handlePlanUpdate,
  handleToolCall,
  type HandlerContext,
} from './sessionUpdateHandlers';

vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn() } }));

function context(transport: TransportHandler) {
  const emitted: AgentMessage[] = [];
  const ctx: HandlerContext = {
    transport,
    activeToolCalls: new Set(),
    toolCallStartTimes: new Map(),
    toolCallTimeouts: new Map(),
    toolCallIdToNameMap: new Map(),
    idleTimeout: null,
    toolCallCountSincePrompt: 0,
    emit: (msg) => emitted.push(msg),
    emitIdleStatus: vi.fn(),
    clearIdleTimeout: vi.fn(),
    setIdleTimeout: vi.fn(),
  };
  return { ctx, messages: () => emitted, toolCalls: () => emitted.filter((msg) => msg.type === 'tool-call') };
}

describe('handleToolCall', () => {
  let ctx: HandlerContext | undefined;

  afterEach(() => {
    ctx?.toolCallTimeouts.forEach((timeout) => clearTimeout(timeout));
    ctx = undefined;
  });

  it('emits the tool a Qoder mcp_call runs, with its arguments flat and no wrapper title', () => {
    const handler = context(new QoderTransport('qoder'));
    ctx = handler.ctx;

    handleToolCall({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_00_a',
      kind: 'other',
      title: 'mcp_call',
      rawInput: { toolName: 'mcp__happy__preview_html', arguments: { path: '/tmp/a.html' } },
      _meta: { qoder: { toolName: 'mcp_call' } },
    }, ctx);

    expect(handler.toolCalls()).toEqual([{ type: 'tool-call', toolName: 'mcp__happy__preview_html', args: { path: '/tmp/a.html' }, callId: 'call_00_a' }]);
    expect(ctx.toolCallIdToNameMap.get('call_00_a')).toBe('mcp__happy__preview_html');
  });

  it('emits the tool an Antigravity call_mcp_tool runs, with flat arguments and no wrapper title', () => {
    const handler = context(new AntigravityTransport('antigravity'));
    ctx = handler.ctx;

    handleToolCall({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_00_ag',
      kind: 'execute',
      title: 'MCP Tool preview_html',
      rawInput: {
        ServerName: 'happy',
        ToolName: 'preview_html',
        Arguments: { filePath: '/tmp/a.html', title: 'Preview' },
      },
    }, ctx);

    expect(handler.toolCalls()).toEqual([{
      type: 'tool-call',
      toolName: 'mcp__happy__preview_html',
      args: { filePath: '/tmp/a.html', title: 'Preview' },
      callId: 'call_00_ag',
    }]);
    expect(ctx.toolCallIdToNameMap.get('call_00_ag')).toBe('mcp__happy__preview_html');
  });

  it('keeps rawInput and the title as description for calls the transport does not unwrap', () => {
    const handler = context(new DefaultTransport('test'));
    ctx = handler.ctx;

    handleToolCall({ sessionUpdate: 'tool_call', toolCallId: 'call_01_b', kind: 'execute', title: 'git status', rawInput: { command: 'git status' } }, ctx);

    expect(handler.toolCalls()).toEqual([{ type: 'tool-call', toolName: 'execute', args: { command: 'git status', description: 'git status' }, callId: 'call_01_b' }]);
  });
});

describe('handlePlanUpdate', () => {
  it('emits the entries ACP sends at the top level', () => {
    const handler = context(new QoderTransport('qoder'));

    const result = handlePlanUpdate({
      sessionUpdate: 'plan',
      entries: [{ content: 'Ship it', status: 'in_progress', priority: 'high' }],
    }, handler.ctx);

    expect(result.handled).toBe(true);
    expect(handler.messages()).toEqual([{
      type: 'event',
      name: 'plan',
      payload: [{ content: 'Ship it', status: 'in_progress', priority: 'high' }],
    }]);
  });

  it('keeps emitting the older plan payload', () => {
    const handler = context(new DefaultTransport('test'));

    const result = handlePlanUpdate({ sessionUpdate: 'plan', plan: { text: 'Legacy plan' } }, handler.ctx);

    expect(result.handled).toBe(true);
    expect(handler.messages()).toEqual([{ type: 'event', name: 'plan', payload: { text: 'Legacy plan' } }]);
  });

  it('ignores an update without a plan', () => {
    const handler = context(new DefaultTransport('test'));

    const result = handlePlanUpdate({ sessionUpdate: 'plan' }, handler.ctx);

    expect(result.handled).toBe(false);
    expect(handler.messages()).toEqual([]);
  });
});

describe('handleAgentMessageChunk', () => {
  it('emits bold-heading markdown chunks as model-output instead of thinking', () => {
    const handler = context(new AntigravityTransport('antigravity'));
    const text = '**矩阵 A 总指挥已确认暂停完毕：**\n- 原定 `08:27';

    const result = handleAgentMessageChunk({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
    }, handler.ctx);

    expect(result.handled).toBe(true);
    expect(handler.messages()).toEqual([{ type: 'model-output', textDelta: text }]);
    expect(handler.ctx.clearIdleTimeout).toHaveBeenCalledTimes(1);
    expect(handler.ctx.setIdleTimeout).toHaveBeenCalledTimes(1);
  });

  it('ignores chunks without string text content', () => {
    const handler = context(new DefaultTransport('test'));

    const result = handleAgentMessageChunk({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'image' },
    }, handler.ctx);

    expect(result.handled).toBe(false);
    expect(handler.messages()).toEqual([]);
  });

  it('still emits thinking events for explicit agent_thought_chunk updates', () => {
    const handler = context(new AntigravityTransport('antigravity'));
    const text = '**Checking status**\nInspecting logs...';

    const result = handleAgentThoughtChunk({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text },
    }, handler.ctx);

    expect(result.handled).toBe(true);
    expect(handler.messages()).toEqual([{
      type: 'event',
      name: 'thinking',
      payload: { text },
    }]);
  });
});
