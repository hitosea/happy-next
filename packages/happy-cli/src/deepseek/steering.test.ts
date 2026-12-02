import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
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
    expect(await bridge.steer('s1', 'p1', 'hello')).toEqual({ accepted: true });
    bridge.dropUnread();
    expect(results).toEqual([{ pendingId: 'p1', outcome: 'dropped' }]);
    // Second call is a no-op
    bridge.dropUnread();
    expect(results).toEqual([{ pendingId: 'p1', outcome: 'dropped' }]);
  });
});
