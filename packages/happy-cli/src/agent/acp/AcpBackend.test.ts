import { describe, expect, it } from 'vitest';
import { RequestError } from '@agentclientprotocol/sdk';
import { AcpBackend, isNonRetryableAcpStartupError, normalizeAcpError } from './AcpBackend';
import { isAntigravityAuthError } from '@/antigravity/constants';

/**
 * Spawns a lightweight inline Node.js JSON-RPC ACP peer over stdio so we can test
 * real `startSession` / `sendPrompt` / `cancel` / `session/resume` / `session/load`
 * behavior without mocking the ACP SDK.
 */
function buildFakeAcpScript(opts: {
  advertiseResume?: boolean;
  advertiseLoad?: boolean;
}): string {
  const advertiseResume = opts.advertiseResume ?? true;
  const advertiseLoad = opts.advertiseLoad ?? true;
  return `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let sessionCounter = 0;

rl.on('line', (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  const { id, method, params } = req;
  if (method === 'initialize') {
    const caps = {
      loadSession: ${advertiseLoad},
      ${advertiseResume ? 'sessionCapabilities: { resume: {} },' : ''}
    };
    send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: caps } });
    return;
  }
  if (method === 'session/new') {
    const sid = 'new-' + (++sessionCounter);
    send({ jsonrpc: '2.0', id, result: { sessionId: sid } });
    return;
  }
  if (method === 'session/resume') {
    send({ jsonrpc: '2.0', id, result: { _meta: { restoredBy: 'resume' } } });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: params.sessionId, update: { sessionUpdate: 'session_info_update', title: 'resumed' } },
    });
    return;
  }
  if (method === 'session/load') {
    send({ jsonrpc: '2.0', id, result: { _meta: { restoredBy: 'load' } } });
    return;
  }
  if (method === 'session/prompt') {
    const text = params?.prompt?.[0]?.text ?? '';
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: JSON.stringify({ method, text, receivedAt: Date.now() }) },
        },
      },
    });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (method === 'session/cancel') {
    if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
  }
});
`;
}

describe('normalizeAcpError', () => {
  it('converts plain JSON-RPC auth error objects into RequestError without losing fields', () => {
    const raw = { code: -32000, message: 'Authentication required', data: { reason: 'no_credentials' } };
    const normalized = normalizeAcpError(raw);

    expect(normalized).toBeInstanceOf(Error);
    expect(normalized).toBeInstanceOf(RequestError);
    expect(normalized.message).toBe('Authentication required');
    expect((normalized as RequestError).code).toBe(-32000);
    expect((normalized as RequestError).data).toEqual({ reason: 'no_credentials' });
    expect(isAntigravityAuthError(normalized.message)).toBe(true);
  });

  it('serializes plain objects without a string message instead of producing [object Object]', () => {
    const normalized = normalizeAcpError({ code: -32000, detail: 'missing token' });

    expect(normalized).toBeInstanceOf(RequestError);
    expect(normalized.message).not.toBe('[object Object]');
    expect(normalized.message).toContain('missing token');
  });

  it('preserves existing Error instances as-is', () => {
    const err = new Error('boom');
    expect(normalizeAcpError(err)).toBe(err);
  });

  it('wraps primitive values in Error', () => {
    const normalized = normalizeAcpError('plain failure');
    expect(normalized).toBeInstanceOf(Error);
    expect(normalized.message).toBe('plain failure');
  });

  it('preserves string codes and data on non-numeric-code objects', () => {
    const normalized = normalizeAcpError({ code: 'ENOENT', message: 'spawn agy ENOENT', data: { path: 'agy' } });
    expect(normalized).toBeInstanceOf(Error);
    expect(normalized.message).toBe('spawn agy ENOENT');
    expect((normalized as Error & { code?: unknown; data?: unknown }).code).toBe('ENOENT');
    expect((normalized as Error & { code?: unknown; data?: unknown }).data).toEqual({ path: 'agy' });
  });
});

describe('isNonRetryableAcpStartupError', () => {
  it('treats ACP authentication required (-32000) and protocol errors as non-retryable', () => {
    expect(isNonRetryableAcpStartupError(normalizeAcpError({ code: -32000, message: 'Authentication required' }))).toBe(true);
    expect(isNonRetryableAcpStartupError(normalizeAcpError({ code: -32600, message: 'Invalid request' }))).toBe(true);
    expect(isNonRetryableAcpStartupError(normalizeAcpError({ code: -32601, message: 'Method not found' }))).toBe(true);
    expect(isNonRetryableAcpStartupError(normalizeAcpError({ code: -32602, message: 'Invalid params' }))).toBe(true);
  });

  it('still allows retries for internal JSON-RPC errors (-32603) and generic errors', () => {
    expect(isNonRetryableAcpStartupError(normalizeAcpError({ code: -32603, message: 'Internal error' }))).toBe(false);
    expect(isNonRetryableAcpStartupError(new Error('temporary failure'))).toBe(false);
  });

  it('treats spawn errors and tracked startupFailure as non-retryable', () => {
    const spawnErr = Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' });
    const exitErr = new Error('Exit code: 1');
    expect(isNonRetryableAcpStartupError(spawnErr)).toBe(true);
    expect(isNonRetryableAcpStartupError(exitErr, exitErr)).toBe(true);
  });
});

describe('AcpBackend first-prompt MCP discovery readiness and resume fallback', () => {
  it('waits for remaining MCP discovery window on first sendPrompt, then skips wait on subsequent turns', async () => {
    const backend = new AcpBackend({
      agentName: 'fake-acp',
      cwd: process.cwd(),
      command: process.execPath,
      args: ['-e', buildFakeAcpScript({})],
      mcpServers: { happy: { type: 'http', url: 'http://127.0.0.1:12345' } },
      mcpDiscoveryDelayMs: 180,
    });
    const received: Array<{ text: string; receivedAt: number }> = [];
    const promptDispatchedAt: number[] = [];
    backend.onMessage((msg) => {
      if (msg.type === 'event' && msg.name === 'prompt_dispatched') {
        promptDispatchedAt.push(Date.now());
      }
      if (msg.type === 'model-output' && msg.textDelta) {
        received.push(JSON.parse(msg.textDelta));
      }
    });

    try {
      const { sessionId } = await backend.startSession();
      const readyAt = Date.now();

      await backend.sendPrompt(sessionId, 'first-turn');
      const afterFirst = Date.now();
      await backend.sendPrompt(sessionId, 'second-turn');
      const afterSecond = Date.now();

      expect(received.map((r) => r.text)).toEqual(['first-turn', 'second-turn']);
      expect(promptDispatchedAt).toHaveLength(2);
      expect(promptDispatchedAt[0] - readyAt).toBeGreaterThanOrEqual(150);
      expect(promptDispatchedAt[0]).toBeLessThanOrEqual(received[0].receivedAt);
      expect(received[0].receivedAt - readyAt).toBeGreaterThanOrEqual(150);
      expect(afterSecond - afterFirst).toBeLessThan(120);
    } finally {
      await backend.dispose();
    }
  });

  it('adds 0ms wait when MCP discovery window already elapsed before first sendPrompt', async () => {
    const backend = new AcpBackend({
      agentName: 'fake-acp',
      cwd: process.cwd(),
      command: process.execPath,
      args: ['-e', buildFakeAcpScript({})],
      mcpServers: { happy: { type: 'http', url: 'http://127.0.0.1:12345' } },
      mcpDiscoveryDelayMs: 100,
    });

    try {
      const { sessionId } = await backend.startSession();
      await new Promise((resolve) => setTimeout(resolve, 140));
      const beforePrompt = Date.now();
      await backend.sendPrompt(sessionId, 'after-window');
      const promptElapsed = Date.now() - beforePrompt;

      expect(promptElapsed).toBeLessThan(90);
    } finally {
      await backend.dispose();
    }
  });

  it('does not wait when no MCP servers are configured', async () => {
    const backend = new AcpBackend({
      agentName: 'fake-acp',
      cwd: process.cwd(),
      command: process.execPath,
      args: ['-e', buildFakeAcpScript({})],
      mcpServers: {},
    });

    try {
      const { sessionId } = await backend.startSession();
      const beforePrompt = Date.now();
      await backend.sendPrompt(sessionId, 'no-mcp');
      const promptElapsed = Date.now() - beforePrompt;

      expect(promptElapsed).toBeLessThan(500);
    } finally {
      await backend.dispose();
    }
  });

  it('aborts the MCP discovery wait cleanly on cancel() without sending the prompt', async () => {
    const backend = new AcpBackend({
      agentName: 'fake-acp',
      cwd: process.cwd(),
      command: process.execPath,
      args: ['-e', buildFakeAcpScript({})],
      mcpServers: { happy: { type: 'http', url: 'http://127.0.0.1:12345' } },
      mcpDiscoveryDelayMs: 600,
    });
    const received: string[] = [];
    backend.onMessage((msg) => {
      if (msg.type === 'model-output' && msg.textDelta) {
        received.push(JSON.parse(msg.textDelta).text);
      }
    });

    try {
      const { sessionId } = await backend.startSession();
      const startedAt = Date.now();
      const promptPromise = backend.sendPrompt(sessionId, 'cancelled-before-send');
      await new Promise((resolve) => setTimeout(resolve, 40));
      await backend.cancel(sessionId);
      await promptPromise;

      expect(Date.now() - startedAt).toBeLessThan(350);
      expect(received).toEqual([]);
    } finally {
      await backend.dispose();
    }
  });

  it('uses session/resume when advertised and falls back to session/load when resume is not advertised', async () => {
    const resumeMethodsCalled: string[] = [];
    const makeTrackingScript = (advertiseResume: boolean) => `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          ${advertiseResume ? 'sessionCapabilities: { resume: {} },' : ''}
        },
      },
    });
  } else if (method === 'session/resume' || method === 'session/load') {
    process.stderr.write('RESTORE_METHOD:' + method + '\\n');
    send({ jsonrpc: '2.0', id, result: {} });
  } else if (method === 'session/new') {
    process.stderr.write('RESTORE_METHOD:session/new\\n');
    send({ jsonrpc: '2.0', id, result: { sessionId: 'fallback-new' } });
  }
});
`;

    for (const advertiseResume of [true, false]) {
      const backend = new AcpBackend({
        agentName: 'fake-acp',
        cwd: process.cwd(),
        command: process.execPath,
        args: ['-e', makeTrackingScript(advertiseResume)],
        resumeSessionId: 'persisted-session-1',
        resumeMethod: 'resume',
        transportHandler: {
          agentName: 'fake-acp',
          getInitTimeout: () => 5000,
          getToolPatterns: () => [],
          handleStderr: (text) => {
            const match = text.match(/RESTORE_METHOD:(\S+)/);
            if (match) resumeMethodsCalled.push(match[1]);
            return { message: null };
          },
        },
      });
      try {
        await backend.startSession();
        expect(backend.getSessionId()).toBe('persisted-session-1');
      } finally {
        await backend.dispose();
      }
    }

    expect(resumeMethodsCalled).toEqual(['session/resume', 'session/load']);
  });

  it('syncs live session_info_update titles, suppresses resumed baseline snapshot, and marks explicit /rename', async () => {
    const titleScript = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } });
  } else if (method === 'session/resume') {
    send({ jsonrpc: '2.0', id, result: {} });
    // Stale baseline snapshot emitted right after resume (should NOT overwrite Happy's title)
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'session_info_update', title: 'Old Resumed Title' } } });
  } else if (method === 'session/prompt') {
    const text = params?.prompt?.[0]?.text ?? '';
    if (text.startsWith('/rename ')) {
      const renamed = text.slice('/rename '.length).trim();
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'session_info_update', title: renamed } } });
    } else {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'session_info_update', title: 'Fresh Auto Title' } } });
    }
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
`;
    const titleEvents: Array<{ title: string; explicitRename: boolean }> = [];
    const backend = new AcpBackend({
      agentName: 'fake-acp',
      cwd: process.cwd(),
      command: process.execPath,
      args: ['-e', titleScript],
      resumeSessionId: 'resumed-title-1',
      resumeMethod: 'resume',
      transportHandler: {
        agentName: 'fake-acp',
        getInitTimeout: () => 5000,
        getToolPatterns: () => [],
      },
    });
    backend.onMessage((msg) => {
      if (msg.type === 'event' && msg.name === 'session_info_update') {
        titleEvents.push(msg.payload as { title: string; explicitRename: boolean });
      }
    });
    try {
      const { sessionId } = await backend.startSession();
      // Baseline snapshot emitted during resume must be suppressed
      expect(titleEvents).toEqual([]);

      await backend.sendPrompt(sessionId, 'Build login page');
      expect(titleEvents).toEqual([{ title: 'Fresh Auto Title', explicitRename: false }]);

      await backend.sendPrompt(sessionId, '/rename Auth Refactor');
      expect(titleEvents).toEqual([
        { title: 'Fresh Auto Title', explicitRename: false },
        { title: 'Auth Refactor', explicitRename: true },
      ]);
    } finally {
      await backend.dispose();
    }
  });

  it('suppresses baseline session_info_update emitted BEFORE the session/resume JSON-RPC response returns', async () => {
    const preResponseTitleScript = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } });
  } else if (method === 'session/resume') {
    // Baseline arrives BEFORE the JSON-RPC response to session/resume
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: params.sessionId, update: { sessionUpdate: 'session_info_update', title: 'Pre-Response Baseline Title' } },
    });
    setTimeout(() => {
      send({ jsonrpc: '2.0', id, result: {} });
    }, 30);
  } else if (method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: params.sessionId, update: { sessionUpdate: 'session_info_update', title: 'Live Title After Resume' } },
    });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
`;
    const titleEvents: Array<{ title: string; explicitRename: boolean }> = [];
    const backend = new AcpBackend({
      agentName: 'fake-acp',
      cwd: process.cwd(),
      command: process.execPath,
      args: ['-e', preResponseTitleScript],
      resumeSessionId: 'resumed-pre-response-1',
      resumeMethod: 'resume',
      transportHandler: {
        agentName: 'fake-acp',
        getInitTimeout: () => 5000,
        getToolPatterns: () => [],
      },
    });
    backend.onMessage((msg) => {
      if (msg.type === 'event' && msg.name === 'session_info_update') {
        titleEvents.push(msg.payload as { title: string; explicitRename: boolean });
      }
    });
    try {
      const { sessionId } = await backend.startSession();
      expect(titleEvents).toEqual([]);

      await backend.sendPrompt(sessionId, 'Continue work');
      expect(titleEvents).toEqual([{ title: 'Live Title After Resume', explicitRename: false }]);
    } finally {
      await backend.dispose();
    }
  });

  it('does not swallow the first post-restore session_info_update after sendPrompt when restore emitted no baseline', async () => {
    const noBaselineScript = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } });
  } else if (method === 'session/resume' || method === 'session/load') {
    // No baseline session_info_update emitted during restore
    send({ jsonrpc: '2.0', id, result: {} });
  } else if (method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: params.sessionId, update: { sessionUpdate: 'session_info_update', title: 'First Real Post-Restore Title' } },
    });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
`;
    for (const resumeMethod of ['resume', 'load'] as const) {
      const titleEvents: Array<{ title: string; explicitRename: boolean }> = [];
      const backend = new AcpBackend({
        agentName: 'fake-acp',
        cwd: process.cwd(),
        command: process.execPath,
        args: ['-e', noBaselineScript],
        resumeSessionId: `restored-no-baseline-${resumeMethod}`,
        resumeMethod,
        transportHandler: {
          agentName: 'fake-acp',
          getInitTimeout: () => 5000,
          getToolPatterns: () => [],
        },
      });
      backend.onMessage((msg) => {
        if (msg.type === 'event' && msg.name === 'session_info_update') {
          titleEvents.push(msg.payload as { title: string; explicitRename: boolean });
        }
      });
      try {
        const { sessionId } = await backend.startSession();
        expect(titleEvents).toEqual([]);

        await backend.sendPrompt(sessionId, 'Build metrics dashboard');
        expect(titleEvents).toEqual([{ title: 'First Real Post-Restore Title', explicitRename: false }]);
      } finally {
        await backend.dispose();
      }
    }
  });
});
