import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEEPSEEK_INTERACTIVE_TOOLS_ENV,
  DEEPSEEK_STEER_PORT_ENV,
  DEEPSEEK_STEER_TOKEN_ENV,
  DeepSeekSteerBridge,
  renderDeepSeekSteerPluginSource,
} from './steering';

vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn() } }));

describe('DeepSeekSteerBridge', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    delete process.env[DEEPSEEK_STEER_PORT_ENV];
    delete process.env[DEEPSEEK_STEER_TOKEN_ENV];
    delete process.env[DEEPSEEK_INTERACTIVE_TOOLS_ENV];
  });

  it('rejects connections with an invalid token and stays not ready', async () => {
    const onReady = vi.fn();
    const bridge = await DeepSeekSteerBridge.create({
      onReady,
      onResult: vi.fn(),
    });
    cleanups.push(() => bridge.close());

    const socket = net.createConnection({ host: '127.0.0.1', port: bridge.port });
    cleanups.push(() => socket.destroy());
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    socket.write(`${JSON.stringify({ type: 'hello', token: 'wrong-token' })}\n`);
    await closed;

    expect(onReady).not.toHaveBeenCalled();
    expect(bridge.isReady()).toBe(false);
    expect(await bridge.steer('s1', 'p1', 'hi')).toEqual({ accepted: false, reason: 'not_ready' });
  });

  it('connects the rendered Cordis plugin, calls agent.steer(), and reports claimed and discarded outcomes', async () => {
    const results: Array<{ pendingId: string; outcome: 'read' | 'dropped' }> = [];
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((resolve) => { resolveReady = resolve; });

    const bridge = await DeepSeekSteerBridge.create({
      onReady: () => resolveReady(),
      onResult: (pendingId, outcome) => results.push({ pendingId, outcome }),
    });
    cleanups.push(() => bridge.close());

    // Load the rendered ESM plugin directly into a fake Cordis ctx
    const tempDir = mkdtempSync(join(tmpdir(), 'happy-dsh-steer-test-'));
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
    const pluginPath = join(tempDir, 'happy-steer-bridge.mjs');
    writeFileSync(pluginPath, renderDeepSeekSteerPluginSource(), 'utf8');

    process.env[DEEPSEEK_STEER_PORT_ENV] = String(bridge.port);
    process.env[DEEPSEEK_STEER_TOKEN_ENV] = bridge.token;

    const events = new EventEmitter();
    const steeredMessages: Array<{ id: string; role: string; content: unknown[]; source: unknown }> = [];
    const fakeAgent = {
      id: 'sess-1',
      session: { id: 'sess-1' },
      status: 'running',
      steer: vi.fn((message: { id: string; role: string; content: unknown[]; source: unknown }) => {
        steeredMessages.push(message);
      }),
    };
    const disposers: Array<() => void> = [];
    const fakeCtx = {
      agents: { get: (id: string) => (id === 'sess-1' ? fakeAgent : undefined) },
      on: (event: string, listener: (...args: unknown[]) => void) => {
        events.on(event, listener);
      },
      effect: (factory: () => () => void) => {
        disposers.push(factory());
      },
    };
    cleanups.push(() => disposers.forEach((dispose) => dispose()));

    const plugin = await import(pathToFileURL(pluginPath).href);
    plugin.apply(fakeCtx);
    await readyPromise;

    expect(bridge.isReady()).toBe(true);

    // 1. Steer while running -> accepted, then claimed -> 'read'
    const ack1 = await bridge.steer('sess-1', 'p1', 'also check tests');
    expect(ack1).toEqual({ accepted: true });
    expect(fakeAgent.steer).toHaveBeenCalledTimes(1);
    expect(steeredMessages[0]).toMatchObject({
      role: 'user',
      content: [{ type: 'text', text: 'also check tests' }],
      source: { kind: 'user' },
    });

    events.emit('agent/inbox/claimed', { agent: fakeAgent, message: steeredMessages[0], turn: 1 });
    await vi.waitFor(() => {
      expect(results).toEqual([{ pendingId: 'p1', outcome: 'read' }]);
    });

    // 2. Steer while running -> accepted, then discarded -> 'dropped'
    const ack2 = await bridge.steer('sess-1', 'p2', 'cancelled steer');
    expect(ack2).toEqual({ accepted: true });
    events.emit('agent/inbox/discarded', { agent: fakeAgent, message: steeredMessages[1] });
    await vi.waitFor(() => {
      expect(results).toEqual([
        { pendingId: 'p1', outcome: 'read' },
        { pendingId: 'p2', outcome: 'dropped' },
      ]);
    });

    // 3. Steer when idle -> rejected with not_running
    fakeAgent.status = 'idle';
    const ack3 = await bridge.steer('sess-1', 'p3', 'too late');
    expect(ack3).toEqual({ accepted: false, reason: 'not_running' });

    // 4. Steer unknown session -> rejected with unavailable
    const ack4 = await bridge.steer('unknown-session', 'p4', 'wrong session');
    expect(ack4).toEqual({ accepted: false, reason: 'unavailable' });
  });

  it('drops unread steers when dropUnread() or close() is called', async () => {
    const results: Array<{ pendingId: string; outcome: 'read' | 'dropped' }> = [];
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((resolve) => { resolveReady = resolve; });

    const bridge = await DeepSeekSteerBridge.create({
      onReady: () => resolveReady(),
      onResult: (pendingId, outcome) => results.push({ pendingId, outcome }),
    });
    cleanups.push(() => bridge.close());

    const socket = net.createConnection({ host: '127.0.0.1', port: bridge.port });
    cleanups.push(() => socket.destroy());
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ type: 'hello', token: bridge.token })}\n`);
    });
    socket.on('data', (chunk) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { type: string; requestId?: string };
        if (msg.type === 'steer') {
          socket.write(`${JSON.stringify({ type: 'steer_ack', requestId: msg.requestId, accepted: true })}\n`);
        }
      }
    });

    await readyPromise;
    expect(bridge.hasInteractiveTools()).toBe(false);
    expect(await bridge.steer('s1', 'p1', 'hello')).toEqual({ accepted: true });
    bridge.dropUnread();
    expect(results).toEqual([{ pendingId: 'p1', outcome: 'dropped' }]);
    // Second call is a no-op
    bridge.dropUnread();
    expect(results).toEqual([{ pendingId: 'p1', outcome: 'dropped' }]);
  });

  it('registers timeout-free AskUserQuestion and ExitPlanMode tools on ctx.tools and forwards answers, rejections, and aborts', async () => {
    const cancelledCallIds: string[] = [];
    let resolveAsk!: (value: { answers: Record<string, string> } | { cancelled: true }) => void;
    const askHandler = vi.fn(({ callId }: { callId: string }) => new Promise<{ answers: Record<string, string> } | { cancelled: true }>((resolve) => {
      if (callId === 'call-abort') {
        // Stay pending until aborted via exec.signal
        return;
      }
      resolveAsk = resolve;
    }));
    const exitPlanHandler = vi.fn(async ({ plan }: { callId: string; plan: string }) => (
      plan.includes('approve') ? { approved: true } : { approved: false, feedback: 'Needs tests' }
    ));

    const bridge = await DeepSeekSteerBridge.create({
      onResult: vi.fn(),
      interactiveTools: {
        askUserQuestion: askHandler,
        exitPlanMode: exitPlanHandler,
        onCancel: (callId) => cancelledCallIds.push(callId),
      },
    });
    cleanups.push(() => bridge.close());

    const tempDir = mkdtempSync(join(tmpdir(), 'happy-dsh-interactive-test-'));
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
    const pluginPath = join(tempDir, 'happy-steer-bridge.mjs');
    writeFileSync(pluginPath, renderDeepSeekSteerPluginSource(), 'utf8');

    process.env[DEEPSEEK_STEER_PORT_ENV] = String(bridge.port);
    process.env[DEEPSEEK_STEER_TOKEN_ENV] = bridge.token;
    process.env[DEEPSEEK_INTERACTIVE_TOOLS_ENV] = '1';

    type RegisteredTool = {
      name: string;
      timeoutMs?: number;
      output: { schema: Record<string, unknown>; render: (args: unknown, value: unknown) => Array<{ type: string; text: string }> };
      execute: (args: unknown, exec: { callId: string; signal: AbortSignal }) => Promise<unknown>;
    };
    const registeredTools = new Map<string, RegisteredTool>();
    const disposers: Array<() => void> = [];
    const fakeCtx = {
      agents: { get: () => undefined },
      tools: {
        register: (definition: RegisteredTool) => {
          registeredTools.set(definition.name, definition);
          return () => { registeredTools.delete(definition.name); };
        },
      },
      on: vi.fn(),
      effect: (factory: () => () => void) => {
        disposers.push(factory());
      },
    };
    cleanups.push(() => disposers.forEach((dispose) => dispose()));

    const plugin = await import(`${pathToFileURL(pluginPath).href}?t=${Date.now()}`);
    await plugin.apply(fakeCtx);

    expect(bridge.isReady()).toBe(true);
    expect(bridge.hasInteractiveTools()).toBe(true);
    expect([...registeredTools.keys()].sort()).toEqual([
      'mcp__happy__ask_user_question',
      'mcp__happy__exit_plan_mode',
    ]);

    const askTool = registeredTools.get('mcp__happy__ask_user_question')!;
    const planTool = registeredTools.get('mcp__happy__exit_plan_mode')!;
    expect(askTool.timeoutMs).toBeUndefined();
    expect(planTool.timeoutMs).toBeUndefined();

    // 1. AskUserQuestion returns answers and renders JSON matching happy-app expectations
    const questions = [{
      question: 'Ship 0.7.3?',
      header: 'Release',
      options: [{ label: 'Yes', description: 'Release now' }, { label: 'No', description: 'Wait' }],
    }];
    const askPromise = askTool.execute({ questions }, { callId: 'call-ask-1', signal: new AbortController().signal });
    await vi.waitFor(() => expect(askHandler).toHaveBeenCalledTimes(1));
    expect(askHandler).toHaveBeenCalledWith({
      callId: 'call-ask-1',
      questions: [{ ...questions[0], multiSelect: false }],
    });
    resolveAsk({ answers: { 'Ship 0.7.3?': 'Yes' } });
    const askResult = await askPromise;
    expect(askResult).toEqual({ answers: { 'Ship 0.7.3?': 'Yes' } });
    expect(askTool.output.render({ questions }, askResult)).toEqual([
      { type: 'text', text: JSON.stringify({ answers: { 'Ship 0.7.3?': 'Yes' } }, null, 2) },
    ]);

    // 2. ExitPlanMode approved & rejected
    const approved = await planTool.execute({ plan: '# Plan approve' }, { callId: 'call-plan-1', signal: new AbortController().signal });
    expect(approved).toEqual({
      approved: true,
      message: 'Plan approved by user. You may now proceed with implementation.',
    });
    await expect(
      planTool.execute({ plan: '# Plan revise' }, { callId: 'call-plan-2', signal: new AbortController().signal }),
    ).rejects.toThrow('Needs tests');

    // 3. AbortSignal cancels the in-flight tool and notifies Happy CLI with callId
    const abortController = new AbortController();
    const abortedPromise = askTool.execute({ questions }, { callId: 'call-abort', signal: abortController.signal });
    await vi.waitFor(() => expect(askHandler).toHaveBeenCalledTimes(2));
    abortController.abort();
    await expect(abortedPromise).rejects.toThrow('Tool call aborted');
    await vi.waitFor(() => expect(cancelledCallIds).toEqual(['call-abort']));
  });

  it('cleans up registered interactive tools and falls back when ctx.tools.register throws', async () => {
    const bridge = await DeepSeekSteerBridge.create({
      onResult: vi.fn(),
      interactiveTools: {
        askUserQuestion: vi.fn(),
        exitPlanMode: vi.fn(),
      },
    });
    cleanups.push(() => bridge.close());

    const tempDir = mkdtempSync(join(tmpdir(), 'happy-dsh-fallback-test-'));
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
    const pluginPath = join(tempDir, 'happy-steer-bridge.mjs');
    writeFileSync(pluginPath, renderDeepSeekSteerPluginSource(), 'utf8');

    process.env[DEEPSEEK_STEER_PORT_ENV] = String(bridge.port);
    process.env[DEEPSEEK_STEER_TOKEN_ENV] = bridge.token;
    process.env[DEEPSEEK_INTERACTIVE_TOOLS_ENV] = '1';

    const firstDisposer = vi.fn();
    let count = 0;
    const disposers: Array<() => void> = [];
    const fakeCtx = {
      agents: { get: () => undefined },
      tools: {
        register: () => {
          count++;
          if (count === 1) return firstDisposer;
          throw new Error('schema mismatch');
        },
      },
      on: vi.fn(),
      effect: (factory: () => () => void) => {
        disposers.push(factory());
      },
    };
    cleanups.push(() => disposers.forEach((dispose) => dispose()));

    const plugin = await import(`${pathToFileURL(pluginPath).href}?t=${Date.now()}`);
    await plugin.apply(fakeCtx);

    expect(firstDisposer).toHaveBeenCalledTimes(1);
    expect(bridge.isReady()).toBe(true);
    expect(bridge.hasInteractiveTools()).toBe(false);
  });
});
