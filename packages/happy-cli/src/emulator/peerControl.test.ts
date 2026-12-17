import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EmulatorControlRequest, EmulatorControlResponse } from 'happy-wire';
import { ApiMachineClient, resolveRemoteEmulatorMachine } from '@/api/apiMachine';
import {
  EMULATOR_PEER_CONTROL_RPC,
  openPeerPayload,
  sealPeerPayload,
} from '@/cli/sessionPeer';

describe('emulator-peer-control E2EE RPC and machine resolution', () => {
  const accountKey = new Uint8Array(randomBytes(32));
  const wrongKey = new Uint8Array(randomBytes(32));

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createMachineClient(opts: {
    id: string;
    host: string;
    displayName?: string;
    emulatorControl?: (params: unknown) => Promise<EmulatorControlResponse>;
    socket?: any;
  }) {
    const client = new ApiMachineClient('test-token', {
      id: opts.id,
      encryptionKey: accountKey,
      encryptionVariant: 'dataKey',
      metadata: {
        host: opts.host,
        ...(opts.displayName ? { displayName: opts.displayName } : {}),
        platform: 'linux',
        happyCliVersion: '0.0.0',
        happyHomeDir: '/tmp',
        homeDir: '/tmp',
      },
      metadataVersion: 0,
      daemonState: null,
      daemonStateVersion: 0,
    } as any);

    client.setRPCHandlers({
      spawnSession: async () => ({ type: 'error', errorMessage: 'unused' }),
      stopSession: () => true,
      requestShutdown: () => {},
      orchestratorCancel: async () => ({ accepted: true }),
      orchestratorReconcile: async () => {},
      updateCli: async () => ({} as any),
      checkCliUpdate: async () => ({} as any),
      cliUpdatePreflight: async () => ({} as any),
      updateAgentCli: async () => ({} as any),
      loadAccountKey: async () => accountKey,
      emulatorControl: opts.emulatorControl,
    } as any);

    if (opts.socket) {
      (client as any).socket = opts.socket;
    }

    return client;
  }

  it('seals and opens emulator-peer-control envelopes with account key and enforces targetMachineId', () => {
    const req: EmulatorControlRequest = { action: 'devices', params: { includeOffline: true, refresh: false } };
    const sealed = sealPeerPayload(
      { targetMachineId: 'machine-mac', request: req },
      accountKey,
      { purpose: 'emulator-peer-control', targetMachineId: 'machine-mac' },
    );

    const opened = openPeerPayload<{ request: EmulatorControlRequest; targetMachineId: string }>(
      sealed,
      accountKey,
      { purpose: 'emulator-peer-control', targetMachineId: 'machine-mac' },
    );
    expect(opened.request).toEqual(req);
    expect(opened.targetMachineId).toBe('machine-mac');

    expect(() =>
      openPeerPayload(sealed, wrongKey, {
        purpose: 'emulator-peer-control',
        targetMachineId: 'machine-mac',
      }),
    ).toThrow(/Failed to decrypt/);

    expect(() =>
      openPeerPayload(sealed, accountKey, {
        purpose: 'emulator-peer-control',
        targetMachineId: 'machine-other',
      }),
    ).toThrow(/targetMachineId mismatch/);
  });

  it('resolves machines by exact machineId, case-insensitive name/host, and handles conflicts, offline, and missing', () => {
    const machines = [
      { machineId: 'm-local', name: 'Linux Box', host: 'devbox', active: true, online: true },
      { machineId: 'm-mac', name: 'Mac mini', host: 'macmini.local', active: true, online: true },
      { machineId: 'm-off', name: 'Old MacBook', active: false, online: false },
      { machineId: 'm-dup-1', name: 'Builder', active: true, online: true },
      { machineId: 'm-dup-2', name: 'builder', active: true, online: true },
    ];

    expect(resolveRemoteEmulatorMachine('m-mac', machines, 'm-local')).toEqual({
      ok: true,
      target: machines[1],
      isSelf: false,
    });

    expect(resolveRemoteEmulatorMachine('mac mini', machines, 'm-local')).toEqual({
      ok: true,
      target: machines[1],
      isSelf: false,
    });

    expect(resolveRemoteEmulatorMachine('MACMINI.LOCAL', machines, 'm-local')).toEqual({
      ok: true,
      target: machines[1],
      isSelf: false,
    });

    expect(resolveRemoteEmulatorMachine('linux box', machines, 'm-local')).toEqual({
      ok: true,
      target: machines[0],
      isSelf: true,
    });

    const dup = resolveRemoteEmulatorMachine('Builder', machines, 'm-local');
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.code).toBe('invalid_request');
      expect(dup.error).toContain('m-dup-1');
      expect(dup.error).toContain('m-dup-2');
    }

    const offline = resolveRemoteEmulatorMachine('Old MacBook', machines, 'm-local');
    expect(offline.ok).toBe(false);
    if (!offline.ok) {
      expect(offline.code).toBe('unavailable');
      expect(offline.error).toContain('offline');
    }

    const missing = resolveRemoteEmulatorMachine('Nonexistent', machines, 'm-local');
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.code).toBe('device_not_found');
      expect(missing.error).toContain('Mac mini (m-mac)');
    }
  });

  it('handles incoming emulator-peer-control RPC end-to-end and round-trips callRemoteEmulatorControl', async () => {
    const remoteEmulatorControl = vi.fn(async (params: unknown): Promise<EmulatorControlResponse> => {
      const req = params as EmulatorControlRequest;
      expect(req.action).toBe('tap');
      return {
        ok: true,
        result: { action: 'tap', data: { ok: true, durationMs: 7 } },
      };
    });
    const localEmulatorControl = vi.fn(async (): Promise<EmulatorControlResponse> => ({
      ok: true,
      result: { action: 'tap', data: { ok: true, durationMs: 1 } },
    }));

    const remoteMachine = createMachineClient({
      id: 'm-mac',
      host: 'macmini.local',
      displayName: 'Mac mini',
      emulatorControl: remoteEmulatorControl,
    });
    const remoteRpcManager = (remoteMachine as any).rpcHandlerManager;

    // Simulate the server forwarding `rpc-call` to remoteMachine's RpcHandlerManager
    const emitWithAck = vi.fn(async (event: string, payload: { method: string; params: unknown }) => {
      expect(event).toBe('rpc-call');
      expect(payload.method).toBe(`m-mac:${EMULATOR_PEER_CONTROL_RPC}`);
      // Outer payload is sealed; plaintext request action must not appear in transit
      expect(JSON.stringify(payload.params)).not.toContain('"tap"');
      const result = await remoteRpcManager.handleRequest({
        method: payload.method,
        params: payload.params,
      });
      return { ok: true, result };
    });

    const localMachine = createMachineClient({
      id: 'm-local',
      host: 'devbox',
      displayName: 'Devbox',
      emulatorControl: localEmulatorControl,
      socket: {
        connected: true,
        timeout: vi.fn(() => ({ emitWithAck })),
      },
    });

    // Local short-circuit for current / local / self id / self displayName
    const localRes = await localMachine.callRemoteEmulatorControl('current', {
      action: 'tap',
      params: { x: 0.5, y: 0.5 },
    });
    expect(localRes).toMatchObject({ ok: true, result: { action: 'tap', data: { durationMs: 1 } } });
    expect(localEmulatorControl).toHaveBeenCalledTimes(1);

    const selfNameRes = await localMachine.callRemoteEmulatorControl('devbox', {
      action: 'tap',
      params: { x: 0.5, y: 0.5 },
    });
    expect(selfNameRes).toMatchObject({ ok: true });
    expect(localEmulatorControl).toHaveBeenCalledTimes(2);

    // Mock /v1/orchestrator/context for remote machine lookup
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            machines: [
              { machineId: 'm-local', name: 'Devbox', active: true, online: true },
              { machineId: 'm-mac', name: 'Mac mini', active: true, online: true, platform: 'darwin' },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const remoteRes = await localMachine.callRemoteEmulatorControl('Mac mini', {
      action: 'tap',
      params: { x: 0.4, y: 0.6 },
    });
    expect(remoteRes).toEqual({
      ok: true,
      result: { action: 'tap', data: { ok: true, durationMs: 7 } },
    });
    expect(remoteEmulatorControl).toHaveBeenCalledWith({
      action: 'tap',
      params: { x: 0.4, y: 0.6 },
    });
  });

  it('returns an actionable upgrade message when remote daemon lacks emulator-peer-control', async () => {
    const emitWithAck = vi.fn(async () => ({
      ok: false,
      error: 'RPC method not available',
    }));

    const localMachine = createMachineClient({
      id: 'm-local',
      host: 'devbox',
      socket: {
        connected: true,
        timeout: vi.fn(() => ({ emitWithAck })),
      },
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            machines: [{ machineId: 'm-old', name: 'Old Mac', active: true, online: true }],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const res = await localMachine.callRemoteEmulatorControl('Old Mac', {
      action: 'devices',
      params: { includeOffline: true, refresh: false },
    });
    expect(res).toEqual({
      ok: false,
      code: 'unavailable',
      error:
        'Target machine "Old Mac" does not support remote emulator control yet (please update happy-cli and restart daemon on that machine).',
    });
  });
});
