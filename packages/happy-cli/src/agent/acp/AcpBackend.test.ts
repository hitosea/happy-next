import { describe, expect, it } from 'vitest';
import { RequestError } from '@agentclientprotocol/sdk';
import { isNonRetryableAcpStartupError, normalizeAcpError } from './AcpBackend';
import { isAntigravityAuthError } from '@/antigravity/constants';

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
