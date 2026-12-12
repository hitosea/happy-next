import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ApiSessionClient } from '@/api/apiSession';
import { startHappyServer } from '@/claude/utils/startHappyServer';
import {
    classifySandboxAccessError,
    fetchSessionBridgeStatus,
    HappyCliError,
    invokeSessionBridgeAction,
    resolveSessionBridgeTarget,
} from './bridgeClient';
import { parsePlatformArgs, readStructuredJsonInput } from './cliIO';
import {
    getSessionBridgeFilePath,
    HAPPY_SESSION_BRIDGE_TOKEN_ENV,
    HAPPY_SESSION_BRIDGE_URL_ENV,
    HAPPY_SESSION_ID_ENV,
    SESSION_BRIDGE_INVOKE_PATH,
    SESSION_BRIDGE_STATUS_PATH,
} from './sessionBridge';

function createFakeClient(sessionId: string): ApiSessionClient {
    return {
        sessionId,
        getMetadataSnapshot: () => ({
            machineId: 'machine-test-1',
            path: '/workspace/demo',
            flavor: 'claude',
        }),
    } as unknown as ApiSessionClient;
}

describe('local session CLI bridge', () => {
    const tempDirs: string[] = [];
    const servers: Array<Awaited<ReturnType<typeof startHappyServer>>> = [];

    afterEach(async () => {
        while (servers.length > 0) {
            const srv = servers.pop()!;
            await srv.stop();
        }
        while (tempDirs.length > 0) {
            rmSync(tempDirs.pop()!, { recursive: true, force: true });
        }
    });

    it('serves authenticated /cli/v1/status and /cli/v1/invoke over loopback and rejects bad tokens', async () => {
        const homeDir = mkdtempSync(join(tmpdir(), 'happy-bridge-'));
        tempDirs.push(homeDir);

        const server = await startHappyServer(createFakeClient('sess-bridge-1'), {
            publishCliBridge: true,
            happyHomeDir: homeDir,
            cliBridgeActions: {
                echo: async (args) => ({ echoed: args.text }),
            },
        });
        servers.push(server);

        // Unauthorized request -> 401
        const unauth = await fetch(`${server.bridgeUrl}${SESSION_BRIDGE_STATUS_PATH}`);
        expect(unauth.status).toBe(401);
        const unauthBody = await unauth.json() as any;
        expect(unauthBody.ok).toBe(false);
        expect(unauthBody.error.code).toBe('unauthorized');

        // Wrong token -> 401
        const wrongToken = await fetch(`${server.bridgeUrl}${SESSION_BRIDGE_INVOKE_PATH}`, {
            method: 'POST',
            headers: {
                Authorization: 'Bearer wrong-token',
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ action: 'echo', args: { text: 'hi' } }),
        });
        expect(wrongToken.status).toBe(401);

        // Bridge descriptor file exists on disk
        const filePath = getSessionBridgeFilePath('sess-bridge-1', homeDir)!;
        expect(existsSync(filePath)).toBe(true);

        // Fetch status via env coordinates
        const statusFromEnv = await fetchSessionBridgeStatus({
            env: {
                [HAPPY_SESSION_ID_ENV]: 'sess-bridge-1',
                [HAPPY_SESSION_BRIDGE_URL_ENV]: server.bridgeUrl,
                [HAPPY_SESSION_BRIDGE_TOKEN_ENV]: server.bridgeToken,
            },
        });
        expect(statusFromEnv).toMatchObject({
            sessionId: 'sess-bridge-1',
            machineId: 'machine-test-1',
            cwd: '/workspace/demo',
            flavor: 'claude',
            pid: process.pid,
        });
        expect(statusFromEnv?.actions).toContain('echo');
        expect(statusFromEnv?.actions).toContain('status');

        // Resolve via descriptor file fallback when URL/token env vars were stripped
        const fileTarget = resolveSessionBridgeTarget(
            { [HAPPY_SESSION_ID_ENV]: 'sess-bridge-1' },
            { happyHomeDir: homeDir },
        );
        expect(fileTarget).toMatchObject({
            url: server.bridgeUrl,
            token: server.bridgeToken,
            sessionId: 'sess-bridge-1',
            source: 'file',
        });

        // Invoke registered action
        const echoed = await invokeSessionBridgeAction<{ echoed: string }>(
            'echo',
            { text: 'hello world' },
            {
                env: { [HAPPY_SESSION_ID_ENV]: 'sess-bridge-1' },
                happyHomeDir: homeDir,
            },
        );
        expect(echoed).toEqual({ echoed: 'hello world' });

        // Unknown action returns structured error
        await expect(
            invokeSessionBridgeAction('does_not_exist', {}, {
                env: { [HAPPY_SESSION_ID_ENV]: 'sess-bridge-1' },
                happyHomeDir: homeDir,
            }),
        ).rejects.toMatchObject({
            code: 'unknown_action',
        });

        // Cleanup removes bridge file on stop()
        await server.stop();
        servers.pop();
        expect(existsSync(filePath)).toBe(false);
    });

    it('classifies nested fetch EPERM/EACCES errors as runtime_access_denied with sandbox guidance', () => {
        const cause = Object.assign(new Error('connect EPERM 127.0.0.1:43210'), { code: 'EPERM' });
        const fetchErr = new TypeError('fetch failed', { cause });

        const codexClassified = classifySandboxAccessError(fetchErr, {
            env: { CODEX_SANDBOX: 'seatbelt' },
        });
        expect(codexClassified).toBeInstanceOf(HappyCliError);
        expect(codexClassified?.code).toBe('runtime_access_denied');
        expect(codexClassified?.message).toContain('Codex sandbox');
        expect(codexClassified?.nextSteps?.join(' ')).toContain('escalation');
        expect(codexClassified?.nextSteps?.join(' ')).toContain('Do not restart');

        const dshClassified = classifySandboxAccessError(fetchErr, {
            env: { DSH_PERMISSION_MODE: 'workspace-write' },
        });
        expect(dshClassified?.code).toBe('runtime_access_denied');
        expect(dshClassified?.message).toContain('DeepSeek sandbox');
        expect(dshClassified?.nextSteps?.join(' ')).toContain('danger-full-access');

        const metadataDenied = classifySandboxAccessError(
            Object.assign(new Error('EACCES'), { code: 'EACCES' }),
            { metadataPath: '/home/user/.happy/run/sessions/s1.json', env: {} },
        );
        expect(metadataDenied?.code).toBe('runtime_access_denied');
        expect(metadataDenied?.message).toContain('/home/user/.happy/run/sessions/s1.json');

        // ECONNREFUSED is NOT a sandbox access denial
        const connRefused = Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' });
        expect(classifySandboxAccessError(connRefused, { env: {} })).toBeNull();
    });

    it('parses CLI flags and structured JSON input from inline flag, stdin, or file', async () => {
        const homeDir = mkdtempSync(join(tmpdir(), 'happy-io-'));
        tempDirs.push(homeDir);
        const jsonPath = join(homeDir, 'payload.json');
        writeFileSync(jsonPath, JSON.stringify({ title: 'Run tests', tasks: [1, 2] }), 'utf8');

        const inlineParsed = parsePlatformArgs(['submit', '--input', '{"hello":"world"}', '--json']);
        expect(inlineParsed.positionals).toEqual(['submit']);
        expect(inlineParsed.flags.json).toBe(true);
        expect(await readStructuredJsonInput(inlineParsed.flags)).toEqual({ hello: 'world' });

        const fileParsed = parsePlatformArgs(['submit', '--input-file', jsonPath]);
        expect(await readStructuredJsonInput(fileParsed.flags)).toEqual({ title: 'Run tests', tasks: [1, 2] });

        const stdinParsed = parsePlatformArgs(['submit', '--input', '-']);
        expect(
            await readStructuredJsonInput(stdinParsed.flags, { readStdin: async () => '{"from":"stdin"}' }),
        ).toEqual({ from: 'stdin' });
    });
});
