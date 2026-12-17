import { describe, expect, it } from 'vitest';
import {
  PUBLIC_DAEMON_SUBCOMMANDS,
  resolveCliInvocation,
  suggestClosestCommand,
} from './commandRouting';

describe('resolveCliInvocation', () => {
  it('shows help when no arguments are provided', () => {
    expect(resolveCliInvocation([])).toEqual({ kind: 'help' });
  });

  it('handles top-level help and version flags', () => {
    expect(resolveCliInvocation(['-h'])).toEqual({ kind: 'help' });
    expect(resolveCliInvocation(['--help'])).toEqual({ kind: 'help' });
    expect(resolveCliInvocation(['-v'])).toEqual({ kind: 'version' });
    expect(resolveCliInvocation(['--version'])).toEqual({ kind: 'version' });
  });

  it('rejects implicit Claude flags and bare -- at top level', () => {
    expect(resolveCliInvocation(['--yolo'])).toEqual({
      kind: 'unknown-option',
      option: '--yolo',
    });
    expect(resolveCliInvocation(['--resume'])).toEqual({
      kind: 'unknown-option',
      option: '--resume',
    });
    expect(resolveCliInvocation(['--', 'fix', 'the', 'tests'])).toEqual({
      kind: 'unknown-option',
      option: '--',
    });
  });

  it('accepts explicit Claude invocations and options', () => {
    expect(resolveCliInvocation(['claude'])).toEqual({
      kind: 'claude',
      args: [],
      passthrough: false,
    });
    expect(resolveCliInvocation(['claude', '--yolo'])).toEqual({
      kind: 'claude',
      args: ['--yolo'],
      passthrough: false,
    });
    expect(resolveCliInvocation(['claude', 'fix the tests'])).toEqual({
      kind: 'claude',
      args: ['fix the tests'],
      passthrough: false,
    });
    expect(resolveCliInvocation(['claude', '--', 'fix', 'the', 'tests'])).toEqual({
      kind: 'claude',
      args: ['fix', 'the', 'tests'],
      passthrough: true,
    });
  });

  it('routes known Happy commands including login, logout, qoder, and qodercn aliases', () => {
    expect(resolveCliInvocation(['daemon', 'start'])).toEqual({
      kind: 'happy-command',
      command: 'daemon',
    });
    expect(resolveCliInvocation(['login', '--force'])).toEqual({
      kind: 'happy-command',
      command: 'login',
    });
    expect(resolveCliInvocation(['logout'])).toEqual({
      kind: 'happy-command',
      command: 'logout',
    });
    expect(resolveCliInvocation(['qoder'])).toEqual({
      kind: 'happy-command',
      command: 'qoder',
    });
    expect(resolveCliInvocation(['qodercn'])).toEqual({
      kind: 'happy-command',
      command: 'qodercn',
    });
    expect(resolveCliInvocation(['qoder-cn'])).toEqual({
      kind: 'happy-command',
      command: 'qodercn',
    });
    for (const cmd of ['status', 'context', 'emulator', 'exec', 'transfer', 'run', 'session', 'subsession', 'schedule']) {
      expect(resolveCliInvocation([cmd, '--help'])).toEqual({
        kind: 'happy-command',
        command: cmd,
      });
    }
  });

  it('rejects removed connect command', () => {
    expect(resolveCliInvocation(['connect'])).toMatchObject({
      kind: 'unknown-command',
      command: 'connect',
    });
    expect(resolveCliInvocation(['connect', 'gemini'])).toMatchObject({
      kind: 'unknown-command',
      command: 'connect',
    });
  });

  it('rejects a misspelled command and suggests the intended command', () => {
    expect(resolveCliInvocation(['deamon', 'start'])).toEqual({
      kind: 'unknown-command',
      command: 'deamon',
      suggestion: 'daemon',
    });
    expect(resolveCliInvocation(['qodernc'])).toEqual({
      kind: 'unknown-command',
      command: 'qodernc',
      suggestion: 'qodercn',
    });
    expect(resolveCliInvocation(['logn'])).toEqual({
      kind: 'unknown-command',
      command: 'logn',
      suggestion: 'login',
    });
  });

  it('does not turn an arbitrary positional word into a Claude session', () => {
    expect(resolveCliInvocation(['review'])).toEqual({
      kind: 'unknown-command',
      command: 'review',
      suggestion: undefined,
    });
  });

  it('recognizes transposed letters when suggesting a command', () => {
    expect(resolveCliInvocation(['doctro'])).toMatchObject({
      kind: 'unknown-command',
      suggestion: 'doctor',
    });
  });
});

describe('suggestClosestCommand', () => {
  it('suggests daemon status for a close nested typo', () => {
    expect(suggestClosestCommand('stats', PUBLIC_DAEMON_SUBCOMMANDS)).toBe('status');
  });

  it('does not suggest unrelated nested commands', () => {
    expect(suggestClosestCommand('something-else', PUBLIC_DAEMON_SUBCOMMANDS)).toBeUndefined();
  });
});
