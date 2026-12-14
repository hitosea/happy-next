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
    expect(bridge.hasCompaction()).toBe(false);
  });

  it('keeps inject unchanged and degrades gracefully when optional compaction services are missing or throw', async () => {
    const bridge = await DeepSeekSteerBridge.create({
      onResult: vi.fn(),
    });
    cleanups.push(() => bridge.close());

    const tempDir = mkdtempSync(join(tmpdir(), 'happy-dsh-compact-degrade-'));
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
    const pluginPath = join(tempDir, 'happy-steer-bridge.mjs');
    writeFileSync(pluginPath, renderDeepSeekSteerPluginSource(), 'utf8');

    process.env[DEEPSEEK_STEER_PORT_ENV] = String(bridge.port);
    process.env[DEEPSEEK_STEER_TOKEN_ENV] = bridge.token;

    const fakeAgent = {
      id: 'sess-1',
      session: { id: 'sess-1' },
      status: 'running',
      steer: vi.fn(),
    };
    const disposers: Array<() => void> = [];
    const fakeCtx = {
      agents: { get: (id: string) => (id === 'sess-1' ? fakeAgent : undefined) },
      get: () => {
        throw new Error('service lookup broken');
      },
      on: vi.fn(),
      effect: (factory: () => () => void) => {
        disposers.push(factory());
      },
    };
    cleanups.push(() => disposers.forEach((dispose) => dispose()));

    const plugin = await import(`${pathToFileURL(pluginPath).href}?t=${Date.now()}`);
    expect(plugin.inject).toEqual(['agents', 'tools']);
    await plugin.apply(fakeCtx);

    expect(bridge.isReady()).toBe(true);
    expect(bridge.hasCompaction()).toBe(false);
    expect(await bridge.steer('sess-1', 'p1', 'still works')).toEqual({ accepted: true });
    expect(await bridge.compact('sess-1')).toEqual({
      status: 'error',
      error: 'Compaction bridge is not ready',
    });
  });

  it('executes manual /compact via ctx.commands.execute with live tokenMeter metrics, handles noop/error/cancel, and avoids duplicate callbacks', async () => {
    const startEvents: unknown[] = [];
    const endEvents: unknown[] = [];
    const bridge = await DeepSeekSteerBridge.create({
      onResult: vi.fn(),
      compaction: {
        onStart: (event) => startEvents.push(event),
        onEnd: (event) => endEvents.push(event),
      },
    });
    cleanups.push(() => bridge.close());

    const tempDir = mkdtempSync(join(tmpdir(), 'happy-dsh-compact-cmd-'));
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
    const pluginPath = join(tempDir, 'happy-steer-bridge.mjs');
    writeFileSync(pluginPath, renderDeepSeekSteerPluginSource(), 'utf8');

    process.env[DEEPSEEK_STEER_PORT_ENV] = String(bridge.port);
    process.env[DEEPSEEK_STEER_TOKEN_ENV] = bridge.token;

    const events = new EventEmitter();
    const fakeSession = {
      id: 'sess-1',
      requestContext: () => ({ contextWindow: 128_000 }),
      eventAt: (seq: number) => (seq === 42
        ? {
            seq: 42,
            type: 'compaction/summary',
            data: {
              compactionId: 'cmp-manual-1',
              summary: [{ type: 'text', text: '# Compact Summary\n\nKept decisions.' }],
            },
          }
        : undefined),
    };
    const fakeAgent = {
      id: 'sess-1',
      session: fakeSession,
      status: 'idle',
      steer: vi.fn(),
    };

    let mode: 'success' | 'noop' | 'error' | 'cancel' = 'success';
    let measuredTokens = 12_345;
    const executeMock = vi.fn(async (_agent: unknown, line: string, attachments: unknown[], signal: AbortSignal) => {
      expect(line).toBe('/compact');
      expect(attachments).toEqual([]);
      if (mode === 'success') {
        events.emit('session/event', fakeSession, {
          type: 'compaction/start',
          data: { compactionId: 'cmp-manual-1', turn: null },
        });
        events.emit('session/event', fakeSession, {
          type: 'compaction/summary',
          data: {
            compactionId: 'cmp-manual-1',
            summary: [{ type: 'text', text: '# Compact Summary\n\nKept decisions.' }],
          },
        });
        measuredTokens = 4_200;
        events.emit('session/event', fakeSession, {
          type: 'compaction/end',
          data: { compactionId: 'cmp-manual-1', turn: null },
        });
        return {
          commandId: 'cmd-1',
          result: { kind: 'success', text: 'Compacted 8 history items (~9000 tokens).', sourceEventSeq: 42 },
        };
      }
      if (mode === 'noop') {
        return {
          commandId: 'cmd-2',
          result: { kind: 'success', text: 'No compactable history yet.' },
        };
      }
      if (mode === 'error') {
        return {
          commandId: 'cmd-3',
          result: { kind: 'error', text: 'Compaction could not produce a useful summary.' },
        };
      }
      return await new Promise((resolve) => {
        signal.addEventListener('abort', () => {
          resolve({
            commandId: 'cmd-4',
            result: { kind: 'error', text: 'Compaction cancelled.' },
          });
        }, { once: true });
      });
    });

    const services: Record<string, unknown> = {
      commands: { execute: executeMock },
      tokenMeter: {
        measure: () => ({ totalTokens: measuredTokens }),
      },
    };
    const disposers: Array<() => void> = [];
    const fakeCtx = {
      agents: { get: (id: string) => (id === 'sess-1' ? fakeAgent : undefined) },
      get: (name: string) => services[name],
      on: (event: string, listener: (...args: unknown[]) => void) => {
        events.on(event, listener);
      },
      effect: (factory: () => () => void) => {
        disposers.push(factory());
      },
    };
    cleanups.push(() => disposers.forEach((dispose) => dispose()));

    const plugin = await import(`${pathToFileURL(pluginPath).href}?t=${Date.now()}`);
    await plugin.apply(fakeCtx);

    expect(bridge.isReady()).toBe(true);
    expect(bridge.hasCompaction()).toBe(true);

    // 1. Successful manual compaction
    const res1 = await bridge.compact('sess-1');
    expect(res1).toEqual({
      status: 'compacted',
      compactionId: 'cmp-manual-1',
      summary: '# Compact Summary\n\nKept decisions.',
      message: 'Compacted 8 history items (~9000 tokens).',
      usedTokens: 4_200,
      contextWindow: 128_000,
    });
    // Manual compaction initiated by bridge.compact() must not duplicate callbacks
    expect(startEvents).toEqual([]);
    expect(endEvents).toEqual([]);

    // 2. Noop compaction
    mode = 'noop';
    const res2 = await bridge.compact('sess-1');
    expect(res2).toEqual({
      status: 'noop',
      message: 'No compactable history yet.',
      usedTokens: 4_200,
      contextWindow: 128_000,
    });

    // 3. Error compaction
    mode = 'error';
    const res3 = await bridge.compact('sess-1');
    expect(res3).toEqual({
      status: 'error',
      error: 'Compaction could not produce a useful summary.',
    });

    // 4. Cancelled compaction via AbortSignal -> compact_cancel
    mode = 'cancel';
    const ac = new AbortController();
    const cancelPromise = bridge.compact('sess-1', ac.signal);
    await vi.waitFor(() => expect(executeMock).toHaveBeenCalledTimes(4));
    ac.abort();
    const res4 = await cancelPromise;
    expect(res4).toEqual({
      status: 'cancelled',
      message: 'Compaction cancelled.',
    });
  });

  it('falls back to ctx.compaction.compactNow when ctx.commands is unavailable or returns undefined', async () => {
    const bridge = await DeepSeekSteerBridge.create({
      onResult: vi.fn(),
    });
    cleanups.push(() => bridge.close());

    const tempDir = mkdtempSync(join(tmpdir(), 'happy-dsh-compact-fallback-'));
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
    const pluginPath = join(tempDir, 'happy-steer-bridge.mjs');
    writeFileSync(pluginPath, renderDeepSeekSteerPluginSource(), 'utf8');

    process.env[DEEPSEEK_STEER_PORT_ENV] = String(bridge.port);
    process.env[DEEPSEEK_STEER_TOKEN_ENV] = bridge.token;

    const fakeSession = { id: 'sess-fallback' };
    const fakeAgent = { id: 'sess-fallback', session: fakeSession, status: 'idle', steer: vi.fn() };
    let returnNull = false;
    const compactNow = vi.fn(async () => {
      if (returnNull) return null;
      return {
        compactionId: 'cmp-fb-1',
        summary: [{ type: 'text', text: 'Fallback summary text' }],
      };
    });
    const services: Record<string, unknown> = {
      commands: { execute: vi.fn(async () => undefined) },
      compaction: { compactNow },
      tokenMeter: {
        measure: () => ({ totalTokens: 3_100 }),
        contextPressure: () => ({ contextWindow: 64_000 }),
      },
    };
    const disposers: Array<() => void> = [];
    const fakeCtx = {
      agents: { get: (id: string) => (id === 'sess-fallback' ? fakeAgent : undefined) },
      get: (name: string) => services[name],
      on: vi.fn(),
      effect: (factory: () => () => void) => {
        disposers.push(factory());
      },
    };
    cleanups.push(() => disposers.forEach((dispose) => dispose()));

    const plugin = await import(`${pathToFileURL(pluginPath).href}?t=${Date.now()}`);
    await plugin.apply(fakeCtx);

    expect(bridge.hasCompaction()).toBe(true);
    expect(await bridge.compact('sess-fallback')).toEqual({
      status: 'compacted',
      compactionId: 'cmp-fb-1',
      summary: 'Fallback summary text',
      usedTokens: 3_100,
      contextWindow: 64_000,
    });

    returnNull = true;
    expect(await bridge.compact('sess-fallback')).toEqual({
      status: 'noop',
      message: 'No compactable history yet.',
      usedTokens: 3_100,
      contextWindow: 64_000,
    });
  });

  it('forwards auto and external manual compaction session events with compactionId deduplication', async () => {
    const startEvents: unknown[] = [];
    const endEvents: unknown[] = [];
    const bridge = await DeepSeekSteerBridge.create({
      onResult: vi.fn(),
      compaction: {
        onStart: (event) => startEvents.push(event),
        onEnd: (event) => endEvents.push(event),
      },
    });
    cleanups.push(() => bridge.close());

    const tempDir = mkdtempSync(join(tmpdir(), 'happy-dsh-compact-events-'));
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
    const pluginPath = join(tempDir, 'happy-steer-bridge.mjs');
    writeFileSync(pluginPath, renderDeepSeekSteerPluginSource(), 'utf8');

    process.env[DEEPSEEK_STEER_PORT_ENV] = String(bridge.port);
    process.env[DEEPSEEK_STEER_TOKEN_ENV] = bridge.token;

    const events = new EventEmitter();
    const fakeSession = {
      id: 'sess-auto',
      requestContext: () => ({ contextWindow: 256_000 }),
    };
    const services: Record<string, unknown> = {
      compaction: { compactNow: vi.fn() },
      tokenMeter: {
        measure: () => ({ totalTokens: 8_800 }),
      },
    };
    const disposers: Array<() => void> = [];
    const fakeCtx = {
      agents: { get: () => undefined },
      get: (name: string) => services[name],
      on: (event: string, listener: (...args: unknown[]) => void) => {
        events.on(event, listener);
      },
      effect: (factory: () => () => void) => {
        disposers.push(factory());
      },
    };
    cleanups.push(() => disposers.forEach((dispose) => dispose()));

    const plugin = await import(`${pathToFileURL(pluginPath).href}?t=${Date.now()}`);
    await plugin.apply(fakeCtx);

    // 1. Automatic compaction (turn !== null) with duplicate start & end events
    events.emit('session/event', fakeSession, {
      type: 'compaction/start',
      data: { compactionId: 'cmp-auto-1', turn: 3 },
    });
    events.emit('session/event', fakeSession, {
      type: 'compaction/start',
      data: { compactionId: 'cmp-auto-1', turn: 3 },
    });
    events.emit('session/event', fakeSession, {
      type: 'compaction/summary',
      data: {
        compactionId: 'cmp-auto-1',
        summary: [{ type: 'text', text: 'Auto summary part 1\n' }, { type: 'text', text: 'part 2' }],
      },
    });
    events.emit('session/event', fakeSession, {
      type: 'compaction/end',
      data: { compactionId: 'cmp-auto-1', turn: 3 },
    });
    events.emit('session/event', fakeSession, {
      type: 'compaction/end',
      data: { compactionId: 'cmp-auto-1', turn: 3 },
    });

    // 2. Failed auto compaction
    events.emit('session/event', fakeSession, {
      type: 'compaction/start',
      data: { compactionId: 'cmp-auto-2', turn: 4 },
    });
    events.emit('session/event', fakeSession, {
      type: 'compaction/end',
      data: { compactionId: 'cmp-auto-2', turn: 4, error: 'summary too large' },
    });

    // 3. External manual compaction (turn === null without pending bridge.compact)
    events.emit('session/event', fakeSession, {
      type: 'compaction/start',
      data: { compactionId: 'cmp-ext-manual', turn: null },
    });
    events.emit('session/event', fakeSession, {
      type: 'compaction/summary',
      data: { compactionId: 'cmp-ext-manual', summary: 'External manual summary' },
    });
    events.emit('session/event', fakeSession, {
      type: 'compaction/end',
      data: { compactionId: 'cmp-ext-manual', turn: null },
    });

    await vi.waitFor(() => expect(endEvents).toHaveLength(3));
    expect(startEvents).toEqual([
      { sessionId: 'sess-auto', compactionId: 'cmp-auto-1', trigger: 'auto' },
      { sessionId: 'sess-auto', compactionId: 'cmp-auto-2', trigger: 'auto' },
      { sessionId: 'sess-auto', compactionId: 'cmp-ext-manual', trigger: 'manual' },
    ]);
    expect(endEvents).toEqual([
      {
        sessionId: 'sess-auto',
        compactionId: 'cmp-auto-1',
        trigger: 'auto',
        ok: true,
        summary: 'Auto summary part 1\npart 2',
        usedTokens: 8_800,
        contextWindow: 256_000,
      },
      {
        sessionId: 'sess-auto',
        compactionId: 'cmp-auto-2',
        trigger: 'auto',
        ok: false,
        error: 'summary too large',
      },
      {
        sessionId: 'sess-auto',
        compactionId: 'cmp-ext-manual',
        trigger: 'manual',
        ok: true,
        summary: 'External manual summary',
        usedTokens: 8_800,
        contextWindow: 256_000,
      },
    ]);
  });
});
