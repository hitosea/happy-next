import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AcpBackendOptions } from '../acp/AcpBackend';

const mocks = vi.hoisted(() => ({ createBackend: vi.fn() }));
vi.mock('../acp/AcpBackend', () => ({
  AcpBackend: class {
    constructor(public options: AcpBackendOptions) { mocks.createBackend(options); }
  },
}));
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn() } }));
vi.mock('@/deepseek/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/deepseek/constants')>()),
  resolveDeepSeekCommand: () => '/opt/dsh/dsh',
}));
import { DeepSeekTransport, createDeepSeekBackend, formatDeepSeekSystemPromptPatch } from './deepseek';

describe('formatDeepSeekSystemPromptPatch', () => {
  it('preserves default personaPrefix, sets personaSuffix, and neutralizes {{variable}} placeholders', () => {
    const yaml = formatDeepSeekSystemPromptPatch('Line 1\nUse {{model}} carefully');
    expect(yaml).toBe(
      '- id: system-prompt\n'
      + '  config:\n'
      + '    personaPrefix: "You are a coding agent powered by the {{model}} model."\n'
      + '    personaSuffix: "Line 1\\nUse { {model}} carefully"\n',
    );
  });
});

describe('createDeepSeekBackend', () => {
  it('writes a temporary --patch overlay when systemPrompt is provided and removes it on dispose', () => {
    createDeepSeekBackend({ cwd: '/work', systemPrompt: '  # Options\nRule  ' });
    const opts = mocks.createBackend.mock.calls.at(-1)?.[0] as AcpBackendOptions;
    expect(opts.args?.slice(0, 3)).toEqual(['--profile', 'acp', '--patch']);
    const patchPath = opts.args?.[3];
    expect(typeof patchPath).toBe('string');
    expect(existsSync(patchPath!)).toBe(true);
    expect(readFileSync(patchPath!, 'utf8')).toContain('personaSuffix: "# Options\\nRule"');

    const patchDir = dirname(patchPath!);
    opts.onDispose?.();
    expect(existsSync(patchDir)).toBe(false);
  });

  it('omits --patch and onDispose when systemPrompt is absent or blank', () => {
    createDeepSeekBackend({ cwd: '/work', systemPrompt: '   ' });
    const opts = mocks.createBackend.mock.calls.at(-1)?.[0] as AcpBackendOptions;
    expect(opts.args).toEqual(['--profile', 'acp']);
    expect(opts.onDispose).toBeUndefined();
  });

  it('writes the steer bridge plugin and --patch overlay, sets env vars, and removes them on dispose', () => {
    createDeepSeekBackend({
      cwd: '/work',
      systemPrompt: 'Custom instruction',
      steerBridge: { port: 41234, token: 'secret-token', interactiveTools: true },
    });
    const opts = mocks.createBackend.mock.calls.at(-1)?.[0] as AcpBackendOptions;
    expect(opts.args?.[0]).toBe('--profile');
    expect(opts.args?.[1]).toBe('acp');
    expect(opts.args?.[2]).toBe('--patch');
    expect(opts.args?.[4]).toBe('--patch');
    const steerPatchPath = opts.args?.[5];
    expect(typeof steerPatchPath).toBe('string');
    expect(existsSync(steerPatchPath!)).toBe(true);
    expect(readFileSync(steerPatchPath!, 'utf8')).toContain('id: happy-steer-bridge');
    expect(opts.env?.HAPPY_DSH_STEER_PORT).toBe('41234');
    expect(opts.env?.HAPPY_DSH_STEER_TOKEN).toBe('secret-token');
    expect(opts.env?.HAPPY_DSH_INTERACTIVE_TOOLS).toBe('1');

    const patchDir = dirname(steerPatchPath!);
    opts.onDispose?.();
    expect(existsSync(patchDir)).toBe(false);
  });
});

describe('DeepSeekTransport', () => {
  const transport = new DeepSeekTransport('deepseek');

  it('maps built-in dsh-base tools to Happy card names and inputs', () => {
    expect(transport.identifyToolCall({
      title: 'read',
      kind: 'other',
      rawInput: { file_path: '/repo/a.ts', offset: 1, limit: 50 },
    })).toEqual({
      name: 'Read',
      input: { file_path: '/repo/a.ts', offset: 1, limit: 50 },
    });

    expect(transport.identifyToolCall({
      title: 'write',
      kind: 'other',
      rawInput: { file_path: '/tmp/out.txt', content: 'hi', sandbox_permissions: 'danger-full-access', justification: 'write outside ws' },
    })).toEqual({
      name: 'Write',
      input: { file_path: '/tmp/out.txt', content: 'hi', sandbox_permissions: 'danger-full-access', justification: 'write outside ws' },
    });

    expect(transport.identifyToolCall({
      title: 'edit',
      kind: 'other',
      rawInput: { file_path: '/repo/a.ts', old_string: 'a', new_string: 'b' },
    })).toEqual({
      name: 'Edit',
      input: { file_path: '/repo/a.ts', old_string: 'a', new_string: 'b' },
    });

    expect(transport.identifyToolCall({
      title: 'bash',
      kind: 'other',
      rawInput: { command: 'ls -la', description: 'List files' },
    })).toEqual({
      name: 'Bash',
      input: { command: 'ls -la', description: 'List files' },
    });

    expect(transport.identifyToolCall({
      title: 'grep',
      kind: 'other',
      rawInput: { pattern: 'foo', path: '/repo', include: '*.ts' },
    })).toEqual({
      name: 'Grep',
      input: { pattern: 'foo', path: '/repo', glob: '*.ts' },
    });

    expect(transport.identifyToolCall({
      title: 'glob',
      kind: 'other',
      rawInput: { pattern: '**/*.ts' },
    })).toEqual({
      name: 'Glob',
      input: { pattern: '**/*.ts' },
    });
  });

  it('maps Happy interactive MCP tools to native card names and keeps other MCP tools intact', () => {
    const questions = [{ question: 'Pick one', header: 'Choice', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }], multiSelect: false }];
    expect(transport.identifyToolCall({
      title: 'mcp__happy__ask_user_question',
      kind: 'other',
      rawInput: { questions },
    })).toEqual({
      name: 'AskUserQuestion',
      input: { questions },
    });

    expect(transport.identifyToolCall({
      title: 'mcp__happy__exit_plan_mode',
      kind: 'other',
      rawInput: { plan: '# Plan\n1. Step' },
    })).toEqual({
      name: 'ExitPlanMode',
      input: { plan: '# Plan\n1. Step' },
    });

    expect(transport.identifyToolCall({
      title: 'mcp__happy__change_title',
      kind: 'other',
      rawInput: { title: 'My chat' },
    })).toEqual({
      name: 'mcp__happy__change_title',
      input: { title: 'My chat' },
    });
  });
});
