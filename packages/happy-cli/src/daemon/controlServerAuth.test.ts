import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isAllowedLocalHostHeader,
  isAllowedLocalOrigin,
  startDaemonControlServer,
} from '@/daemon/controlServer';

interface HttpResult {
  status: number;
  body: any;
}

function postJson(
  port: number,
  path: string,
  options: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(options.body ?? {});
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body: any = text;
          try {
            body = text ? JSON.parse(text) : null;
          } catch {
            // Keep raw text.
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

describe('daemon controlServer loopback auth', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function startServer(localToken?: string) {
    const emulatorHandler = vi.fn(async (request: any): Promise<any> => ({
      ok: true as const,
      result: {
        action: request.action,
        data: request.action === 'devices' ? { devices: [], sessions: [] } : { ok: true, durationMs: 1 },
      },
    }));
    const computerHandler = vi.fn(async (request: any): Promise<any> => ({
      ok: true as const,
      result: { action: request.action, data: { platform: 'linux', apps: [] } },
    }));
    const server = await startDaemonControlServer({
      localToken,
      getChildren: () => [],
      stopSession: () => false,
      spawnSession: async () => ({ type: 'error', errorMessage: 'unused' }),
      requestShutdown: () => {},
      onHappySessionWebhook: () => {},
      onEmulatorControl: emulatorHandler,
      onComputerControl: computerHandler,
    });
    cleanups.push(server.stop);
    return { server, emulatorHandler, computerHandler };
  }

  it('validates Host and Origin header helpers', () => {
    for (const host of [
      '127.0.0.1',
      '127.0.0.1:54321',
      'localhost:54321',
      'LOCALHOST',
      '[::1]:54321',
      '[::1]',
    ]) {
      expect(isAllowedLocalHostHeader(host)).toBe(true);
    }
    for (const host of [undefined, '', 'evil.example', 'evil.example:80', '127.0.0.1.evil.com', 'localhost:abc', '::1:80', '[::2]:80']) {
      expect(isAllowedLocalHostHeader(host)).toBe(false);
    }
    expect(isAllowedLocalOrigin(undefined)).toBe(true);
    expect(isAllowedLocalOrigin('http://127.0.0.1:54321')).toBe(true);
    expect(isAllowedLocalOrigin('http://localhost:54321')).toBe(true);
    expect(isAllowedLocalOrigin('http://[::1]:54321')).toBe(true);
    expect(isAllowedLocalOrigin('https://evil.example')).toBe(false);
    expect(isAllowedLocalOrigin('null')).toBe(false);
    expect(isAllowedLocalOrigin('file:///tmp/x')).toBe(false);
  });

  it('requires the daemon local token on emulator and computer control routes', async () => {
    const token = 'local-secret-token';
    const { server } = await startServer(token);
    const baseHeaders = { Host: `127.0.0.1:${server.port}` };

    // Computer unified + per-action route
    const computerNoToken = await postJson(server.port, '/computer/control', {
      headers: baseHeaders,
      body: { action: 'capabilities', params: {} },
    });
    expect(computerNoToken.status).toBe(403);
    expect(computerNoToken.body).toMatchObject({ ok: false, code: 'permission_denied' });

    const computerWrongToken = await postJson(server.port, '/computer/control', {
      headers: { ...baseHeaders, 'x-happy-local-token': 'wrong' },
      body: { action: 'capabilities', params: {} },
    });
    expect(computerWrongToken.status).toBe(403);

    const computerActionNoToken = await postJson(server.port, '/computer/capabilities', {
      headers: baseHeaders,
      body: {},
    });
    expect(computerActionNoToken.status).toBe(403);

    const computerOk = await postJson(server.port, '/computer/control', {
      headers: { ...baseHeaders, 'x-happy-local-token': token },
      body: { action: 'capabilities', params: {} },
    });
    expect(computerOk.status).toBe(200);
    expect(computerOk.body.ok).toBe(true);

    const computerActionOk = await postJson(server.port, '/computer/capabilities', {
      headers: { ...baseHeaders, 'x-happy-local-token': token },
      body: {},
    });
    expect(computerActionOk.status).toBe(200);

    // Emulator unified + per-action route
    const emulatorNoToken = await postJson(server.port, '/emulator/control', {
      headers: baseHeaders,
      body: { action: 'devices', params: {} },
    });
    expect(emulatorNoToken.status).toBe(403);
    expect(emulatorNoToken.body).toMatchObject({ ok: false, code: 'invalid_request' });

    const emulatorWrongToken = await postJson(server.port, '/emulator/devices', {
      headers: { ...baseHeaders, authorization: 'Bearer wrong' },
      body: {},
    });
    expect(emulatorWrongToken.status).toBe(403);

    const emulatorOk = await postJson(server.port, '/emulator/control', {
      headers: { ...baseHeaders, 'x-happy-local-token': token },
      body: { action: 'devices', params: {} },
    });
    expect(emulatorOk.status).toBe(200);
    expect(emulatorOk.body.ok).toBe(true);

    const emulatorActionOk = await postJson(server.port, '/emulator/devices', {
      headers: { ...baseHeaders, authorization: `Bearer ${token}` },
      body: {},
    });
    expect(emulatorActionOk.status).toBe(200);
    expect(emulatorActionOk.body.ok).toBe(true);
  });

  it('rejects non-loopback Host headers and cross-site Origins even with a valid token', async () => {
    const token = 'local-secret-token';
    const { server } = await startServer(token);

    const badHost = await postJson(server.port, '/computer/control', {
      headers: { Host: 'evil.example:1234', 'x-happy-local-token': token },
      body: { action: 'capabilities', params: {} },
    });
    expect(badHost.status).toBe(403);
    expect(badHost.body.error).toContain('Forbidden Host');

    const badOrigin = await postJson(server.port, '/computer/control', {
      headers: {
        Host: `127.0.0.1:${server.port}`,
        Origin: 'https://evil.example',
        'x-happy-local-token': token,
      },
      body: { action: 'capabilities', params: {} },
    });
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.body.error).toContain('Forbidden Origin');

    const nullOrigin = await postJson(server.port, '/emulator/control', {
      headers: {
        Host: `127.0.0.1:${server.port}`,
        Origin: 'null',
        'x-happy-local-token': token,
      },
      body: { action: 'devices', params: {} },
    });
    expect(nullOrigin.status).toBe(403);

    const localhostHost = await postJson(server.port, '/computer/control', {
      headers: {
        Host: `localhost:${server.port}`,
        Origin: `http://localhost:${server.port}`,
        'x-happy-local-token': token,
      },
      body: { action: 'capabilities', params: {} },
    });
    expect(localhostHost.status).toBe(200);

    const ipv6Host = await postJson(server.port, '/computer/control', {
      headers: {
        Host: `[::1]:${server.port}`,
        Origin: `http://[::1]:${server.port}`,
        'x-happy-local-token': token,
      },
      body: { action: 'capabilities', params: {} },
    });
    expect(ipv6Host.status).toBe(200);

    // Unprotected daemon management endpoints keep working.
    const list = await postJson(server.port, '/list', {
      headers: { Host: `127.0.0.1:${server.port}` },
      body: {},
    });
    expect(list.status).toBe(200);
  });
});
