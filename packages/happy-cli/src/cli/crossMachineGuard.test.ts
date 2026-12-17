import { describe, it, expect, vi } from 'vitest';
import type { CrossMachinePolicy } from 'happy-wire';
import { enforceCrossMachinePolicy, isUnrestrictedAllowPolicy } from './crossMachineGuard';
import { registerPlatformSessionBridgeActions } from './sessionBridgeActions';
import { SessionBridgeActionError, type SessionBridgeActionHandler } from './sessionBridge';
import { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager';

function createMockClient(overrides: Partial<Record<string, any>> = {}) {
    return {
        sessionId: 'sess-1',
        getMetadataSnapshot: vi.fn(() => ({
            machineId: 'm-dev',
            host: 'DevBox',
            flavor: 'claude',
            path: '/workspace',
        })),
        getCrossMachinePolicy: vi.fn(async (): Promise<CrossMachinePolicy> => ({
            version: 1,
            defaultAction: 'allow',
            rules: [],
        })),
        requestCrossMachineApproval: vi.fn(async () => ({ approved: true, decision: 'approved' })),
        orchestratorGetContext: vi.fn(async () => ({
            data: {
                machines: [
                    { machineId: 'm-dev', displayName: 'DevBox', host: 'dev', active: true },
                    { machineId: 'm-prod', displayName: 'Prod', host: 'prod', active: true },
                    { machineId: 'm-test', displayName: 'Test', host: 'test', active: true },
                ],
            },
        })),
        orchestratorExec: vi.fn(async () => ({ data: { runId: 'run-1', terminal: true, tasks: [] } })),
        orchestratorTransfer: vi.fn(async () => ({ data: { runId: 'run-2', terminal: true, tasks: [] } })),
        orchestratorCallbacksAck: vi.fn(async () => {}),
        peerCreateSession: vi.fn(async () => ({ sessionId: 'sess-new' })),
        peerListSessions: vi.fn(async () => ({
            sessions: [{ sessionId: 'sess-remote', machineId: 'm-prod' }],
        })),
        peerSendToSession: vi.fn(async () => ({ ok: true, delivered: true })),
        subsessionCreate: vi.fn(async () => ({ batchId: 'b1', subsessions: [] })),
        subsessionList: vi.fn(async () => ({
            subsessions: [{ sessionId: 'sub-remote', machineId: 'm-prod', status: 'running' }],
        })),
        scheduledTaskCreate: vi.fn(async () => ({ id: 'task-1' })),
        scheduledTaskList: vi.fn(async () => [{ id: 'task-prod', machineId: 'm-prod' }]),
        scheduledTaskDelete: vi.fn(async () => ({ deleted: true, taskId: 'task-prod' })),
        ...overrides,
    };
}

describe('crossMachineGuard', () => {
    it('detects unrestricted allow policy fast path', () => {
        expect(isUnrestrictedAllowPolicy({ version: 1, defaultAction: 'allow', rules: [] })).toBe(true);
        expect(isUnrestrictedAllowPolicy({
            version: 1,
            defaultAction: 'allow',
            rules: [{ id: 'r1', enabled: false, sourceMachineIds: [], targetMachineIds: ['m-prod'], agents: [], capabilities: [], action: 'deny' }],
        })).toBe(true);
        expect(isUnrestrictedAllowPolicy({ version: 1, defaultAction: 'ask', rules: [] })).toBe(false);
        expect(isUnrestrictedAllowPolicy({
            version: 1,
            defaultAction: 'allow',
            rules: [{ id: 'r1', enabled: true, sourceMachineIds: [], targetMachineIds: ['m-prod'], agents: [], capabilities: [], action: 'ask' }],
        })).toBe(false);
    });

    it('bypasses policy for same-machine targets even when defaultAction is deny', async () => {
        const client = createMockClient({
            getCrossMachinePolicy: vi.fn(async (): Promise<CrossMachinePolicy> => ({
                version: 1,
                defaultAction: 'deny',
                rules: [],
            })),
        });
        await expect(
            enforceCrossMachinePolicy(client as any, {
                capability: 'exec',
                actionName: 'exec',
                targetMachineIds: ['m-dev'],
                summary: 'exec: ls',
            }),
        ).resolves.toBeUndefined();
        expect(client.getCrossMachinePolicy).not.toHaveBeenCalled();
    });

    it('throws 403 cross_machine_permission_denied when a rule denies the target', async () => {
        const client = createMockClient({
            getCrossMachinePolicy: vi.fn(async (): Promise<CrossMachinePolicy> => ({
                version: 1,
                defaultAction: 'allow',
                rules: [{
                    id: 'deny-prod',
                    enabled: true,
                    sourceMachineIds: ['m-dev'],
                    targetMachineIds: ['m-prod'],
                    agents: [],
                    capabilities: ['exec'],
                    action: 'deny',
                    note: '保护生产环境',
                }],
            })),
        });

        await expect(
            enforceCrossMachinePolicy(client as any, {
                capability: 'exec',
                actionName: 'exec',
                targetMachineIds: ['m-test', 'm-prod'],
                summary: 'exec: uname -a',
            }),
        ).rejects.toMatchObject({
            code: 'cross_machine_permission_denied',
            statusCode: 403,
        });
    });

    it('requests interactive approval when a rule returns ask and honors allow/deny/cancel', async () => {
        const askPolicy: CrossMachinePolicy = {
            version: 1,
            defaultAction: 'allow',
            rules: [{
                id: 'ask-prod',
                enabled: true,
                sourceMachineIds: [],
                targetMachineIds: ['m-prod'],
                agents: ['claude'],
                capabilities: ['exec'],
                action: 'ask',
                note: '生产机执行前确认',
            }],
        };

        // Approved
        const allowClient = createMockClient({
            getCrossMachinePolicy: vi.fn(async () => askPolicy),
            requestCrossMachineApproval: vi.fn(async () => ({ approved: true, decision: 'approved' })),
        });
        await expect(
            enforceCrossMachinePolicy(allowClient as any, {
                capability: 'exec',
                actionName: 'exec',
                targetMachineIds: ['m-prod'],
                command: 'uptime',
                summary: 'exec: uptime',
            }),
        ).resolves.toBeUndefined();
        expect(allowClient.requestCrossMachineApproval).toHaveBeenCalledWith(
            expect.objectContaining({
                sourceMachineId: 'm-dev',
                targetMachineIds: ['m-prod'],
                agent: 'claude',
                capability: 'exec',
                command: 'uptime',
                matchedRuleId: 'ask-prod',
            }),
            expect.anything(),
        );

        // Denied
        const denyClient = createMockClient({
            getCrossMachinePolicy: vi.fn(async () => askPolicy),
            requestCrossMachineApproval: vi.fn(async () => ({ approved: false, decision: 'denied' })),
        });
        await expect(
            enforceCrossMachinePolicy(denyClient as any, {
                capability: 'exec',
                actionName: 'exec',
                targetMachineIds: ['m-prod'],
                summary: 'exec: uptime',
            }),
        ).rejects.toMatchObject({
            code: 'cross_machine_permission_denied',
            statusCode: 403,
        });

        // Canceled
        const cancelClient = createMockClient({
            getCrossMachinePolicy: vi.fn(async () => askPolicy),
            requestCrossMachineApproval: vi.fn(async () => ({ approved: false, decision: 'canceled' })),
        });
        await expect(
            enforceCrossMachinePolicy(cancelClient as any, {
                capability: 'exec',
                actionName: 'exec',
                targetMachineIds: ['m-prod'],
                summary: 'exec: uptime',
            }),
        ).rejects.toBeInstanceOf(SessionBridgeActionError);
    });
});

describe('sessionBridgeActions cross-machine enforcement', () => {
    function buildActions() {
        const actions = new Map<string, SessionBridgeActionHandler>();
        registerPlatformSessionBridgeActions(actions);
        return actions;
    }

    it('expands exec --all-online and blocks when any online machine is denied', async () => {
        const actions = buildActions();
        const client = createMockClient({
            getCrossMachinePolicy: vi.fn(async (): Promise<CrossMachinePolicy> => ({
                version: 1,
                defaultAction: 'allow',
                rules: [{
                    id: 'deny-prod',
                    enabled: true,
                    sourceMachineIds: [],
                    targetMachineIds: ['m-prod'],
                    agents: [],
                    capabilities: ['exec'],
                    action: 'deny',
                }],
            })),
        });

        await expect(
            actions.get('exec')!(
                { command: 'hostname', allOnline: true },
                { client: client as any, signal: new AbortController().signal },
            ),
        ).rejects.toMatchObject({ code: 'cross_machine_permission_denied' });
        expect(client.orchestratorExec).not.toHaveBeenCalled();
    });

    it('locks allOnline exec targets to the evaluated machine snapshot when approved', async () => {
        const actions = buildActions();
        const client = createMockClient({
            getCrossMachinePolicy: vi.fn(async (): Promise<CrossMachinePolicy> => ({
                version: 1,
                defaultAction: 'ask',
                rules: [],
            })),
            requestCrossMachineApproval: vi.fn(async () => ({ approved: true, decision: 'approved' })),
        });

        await actions.get('exec')!(
            { command: 'hostname', allOnline: true },
            { client: client as any, signal: new AbortController().signal },
        );
        expect(client.orchestratorExec).toHaveBeenCalledWith(
            expect.objectContaining({
                machineIds: ['m-dev', 'm-prod', 'm-test'],
            }),
        );
    });

    it('checks both remote source and destination machines for transfer', async () => {
        const actions = buildActions();
        const client = createMockClient({
            getCrossMachinePolicy: vi.fn(async (): Promise<CrossMachinePolicy> => ({
                version: 1,
                defaultAction: 'allow',
                rules: [{
                    id: 'deny-prod-transfer',
                    enabled: true,
                    sourceMachineIds: [],
                    targetMachineIds: ['m-prod'],
                    agents: [],
                    capabilities: ['transfer'],
                    action: 'deny',
                }],
            })),
        });

        // Pulling FROM remote m-prod TO current m-dev must still be blocked
        await expect(
            actions.get('transfer')!(
                { fromMachineId: 'm-prod', fromPath: '/etc/a', toMachineIds: ['current'], toPath: '/tmp/a' },
                { client: client as any, signal: new AbortController().signal },
            ),
        ).rejects.toMatchObject({ code: 'cross_machine_permission_denied' });
        expect(client.orchestratorTransfer).not.toHaveBeenCalled();
    });

    it('enforces session.send and schedule.delete by resolving remote target machineId', async () => {
        const actions = buildActions();
        const client = createMockClient({
            getCrossMachinePolicy: vi.fn(async (): Promise<CrossMachinePolicy> => ({
                version: 1,
                defaultAction: 'allow',
                rules: [{
                    id: 'deny-prod-all',
                    enabled: true,
                    sourceMachineIds: [],
                    targetMachineIds: ['m-prod'],
                    agents: [],
                    capabilities: [],
                    action: 'deny',
                }],
            })),
        });

        await expect(
            actions.get('session.send')!(
                { sessionId: 'sess-remote', message: 'hello' },
                { client: client as any, signal: new AbortController().signal },
            ),
        ).rejects.toMatchObject({ code: 'cross_machine_permission_denied' });
        expect(client.peerSendToSession).not.toHaveBeenCalled();

        await expect(
            actions.get('schedule.delete')!(
                { taskId: 'task-prod' },
                { client: client as any, signal: new AbortController().signal },
            ),
        ).rejects.toMatchObject({ code: 'cross_machine_permission_denied' });
        expect(client.scheduledTaskDelete).not.toHaveBeenCalled();
    });
});

describe('RpcHandlerManager permission interceptor', () => {
    it('intercepts cross-machine permission responses even after agent registers its own permission handler', async () => {
        const key = new Uint8Array(32).fill(7);
        const manager = new RpcHandlerManager({
            scopePrefix: 'sess-1',
            encryptionKey: key,
            encryptionVariant: 'dataKey',
        });

        const intercepted: string[] = [];
        const agentHandled: string[] = [];

        manager.registerInterceptor<{ id: string }, void>('permission', async (params) => {
            if (params.id.startsWith('xmp_')) {
                intercepted.push(params.id);
                return { handled: true, result: undefined };
            }
            return { handled: false };
        });

        // Simulate agent overriding the permission handler afterwards
        manager.registerHandler<{ id: string }, void>('permission', async (params) => {
            agentHandled.push(params.id);
        });

        const { encrypt, encodeBase64 } = await import('@/api/encryption');
        await manager.handleRequest({
            method: 'sess-1:permission',
            params: encodeBase64(encrypt(key, 'dataKey', { id: 'xmp_123', approved: true })),
        });
        await manager.handleRequest({
            method: 'sess-1:permission',
            params: encodeBase64(encrypt(key, 'dataKey', { id: 'tool_456', approved: true })),
        });

        expect(intercepted).toEqual(['xmp_123']);
        expect(agentHandled).toEqual(['tool_456']);
    });
});
