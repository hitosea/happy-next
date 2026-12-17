/**
 * HTTP control server for daemon management
 * Provides endpoints for listing sessions, stopping sessions, and daemon shutdown
 */

import fastify, { FastifyInstance } from 'fastify';
import type { Server } from 'node:http';
import { z } from 'zod';
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from 'fastify-type-provider-zod';
import { logger } from '@/ui/logger';
import { Metadata } from '@/api/types';
import { TrackedSession } from './types';
import { SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/registerCommonHandlers';
import {
  EMULATOR_CONTROL_ACTIONS,
  EmulatorControlRequestSchema,
  type EmulatorControlAction,
  type EmulatorControlRequest,
  type EmulatorControlResponse,
  type EmulatorErrorCode,
} from 'happy-wire';

const EMULATOR_ACTION_ROUTE_ALIASES: Readonly<Record<string, EmulatorControlAction>> = {
  devices: 'devices',
  status: 'status',
  attach: 'attach',
  start: 'start',
  detach: 'detach',
  stop: 'detach',
  shutdown: 'shutdown',
  quality: 'setQuality',
  setQuality: 'setQuality',
  'set-quality': 'setQuality',
  screenshot: 'screenshot',
  tap: 'tap',
  doubleTap: 'doubleTap',
  'double-tap': 'doubleTap',
  longPress: 'longPress',
  'long-press': 'longPress',
  swipe: 'swipe',
  gesture: 'gesture',
  type: 'type',
  button: 'button',
  rotate: 'rotate',
  app: 'app',
  permissions: 'permissions',
  openUrl: 'openUrl',
  'open-url': 'openUrl',
  clipboard: 'clipboard',
  ax: 'ax',
  logs: 'logs',
  exec: 'exec',
  crashes: 'crashes',
};

function emulatorErrorHttpStatus(code: EmulatorErrorCode): number {
  switch (code) {
    case 'invalid_request':
      return 400;
    case 'device_not_found':
      return 404;
    case 'already_attached':
    case 'not_attached':
    case 'device_offline':
      return 409;
    case 'unsupported_platform':
    case 'unsupported_action':
      return 501;
    case 'unavailable':
      return 503;
    case 'timeout':
    case 'boot_timeout':
      return 504;
    case 'boot_failed':
    case 'command_failed':
    case 'internal_error':
    default:
      return 500;
  }
}

export function startDaemonControlServer({
  getChildren,
  stopSession,
  spawnSession,
  requestShutdown,
  onHappySessionWebhook,
  onScheduledRunActivity,
  onScheduledRunSettled,
  onEmulatorControl,
  onRemoteEmulatorControl
}: {
  getChildren: () => TrackedSession[];
  stopSession: (sessionId: string) => boolean;
  spawnSession: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>;
  requestShutdown: () => void;
  onHappySessionWebhook: (sessionId: string, metadata: Metadata) => void;
  onScheduledRunActivity?: (runId: string, dispatchToken: string) => boolean;
  onScheduledRunSettled?: (runId: string, dispatchToken: string) => boolean;
  onEmulatorControl?: (request: unknown) => Promise<EmulatorControlResponse>;
  onRemoteEmulatorControl?: (
    machine: string,
    request: EmulatorControlRequest,
    timeoutMs?: number,
  ) => Promise<EmulatorControlResponse>;
}): Promise<{ port: number; server: Server; stop: () => Promise<void> }> {
  return new Promise((resolve) => {
    const app = fastify({
      logger: false // We use our own logger
    });

    // Set up Zod type provider
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const typed = app.withTypeProvider<ZodTypeProvider>();

    // Session reports itself after creation
    typed.post('/session-started', {
      schema: {
        body: z.object({
          sessionId: z.string(),
          metadata: z.any() // Metadata type from API
        }),
        response: {
          200: z.object({
            status: z.literal('ok')
          })
        }
      }
    }, async (request) => {
      const { sessionId, metadata } = request.body;

      logger.debug(`[CONTROL SERVER] Session started: ${sessionId}`);
      onHappySessionWebhook(sessionId, metadata);

      return { status: 'ok' as const };
    });

    // Session reports new message activity so daemon refreshes the scheduled run inactivity watchdog
    typed.post('/scheduled-run-activity', {
      schema: {
        body: z.object({
          runId: z.string().min(1),
          dispatchToken: z.string().min(1)
        }),
        response: {
          200: z.object({
            status: z.literal('ok'),
            refreshed: z.boolean()
          })
        }
      }
    }, async (request) => {
      const { runId, dispatchToken } = request.body;
      const refreshed = onScheduledRunActivity ? onScheduledRunActivity(runId, dispatchToken) : false;
      return { status: 'ok' as const, refreshed };
    });

    // Session reports that a scheduled task run has finished so daemon can clear its timeout watchdog
    typed.post('/scheduled-run-settled', {
      schema: {
        body: z.object({
          runId: z.string().min(1),
          dispatchToken: z.string().min(1)
        }),
        response: {
          200: z.object({
            status: z.literal('ok'),
            cleared: z.boolean()
          })
        }
      }
    }, async (request) => {
      const { runId, dispatchToken } = request.body;
      const cleared = onScheduledRunSettled ? onScheduledRunSettled(runId, dispatchToken) : false;
      logger.debug(`[CONTROL SERVER] Scheduled run settled: ${runId} (cleared=${cleared})`);
      return { status: 'ok' as const, cleared };
    });

    // List all tracked sessions
    typed.post('/list', {
      schema: {
        response: {
          200: z.object({
            children: z.array(z.object({
              startedBy: z.string(),
              happySessionId: z.string(),
              pid: z.number()
            }))
          })
        }
      }
    }, async () => {
      const children = getChildren();
      logger.debug(`[CONTROL SERVER] Listing ${children.length} sessions`);
      return { 
        children: children
          .filter(child => child.happySessionId !== undefined)
          .map(child => ({
            startedBy: child.startedBy,
            happySessionId: child.happySessionId!,
            pid: child.pid
          }))
      }
    });

    // Stop specific session
    typed.post('/stop-session', {
      schema: {
        body: z.object({
          sessionId: z.string()
        }),
        response: {
          200: z.object({
            success: z.boolean()
          })
        }
      }
    }, async (request) => {
      const { sessionId } = request.body;

      logger.debug(`[CONTROL SERVER] Stop session request: ${sessionId}`);
      const success = stopSession(sessionId);
      return { success };
    });

    // Spawn new session
    typed.post('/spawn-session', {
      schema: {
        body: z.object({
          directory: z.string(),
          sessionId: z.string().optional()
        }),
        response: {
          200: z.object({
            success: z.boolean(),
            sessionId: z.string().optional(),
            approvedNewDirectoryCreation: z.boolean().optional()
          }),
          409: z.object({
            success: z.boolean(),
            requiresUserApproval: z.boolean().optional(),
            actionRequired: z.string().optional(),
            directory: z.string().optional()
          }),
          500: z.object({
            success: z.boolean(),
            error: z.string().optional()
          })
        }
      }
    }, async (request, reply) => {
      const { directory, sessionId } = request.body;

      logger.debug(`[CONTROL SERVER] Spawn session request: dir=${directory}, sessionId=${sessionId || 'new'}`);
      const result = await spawnSession({ directory, sessionId });

      switch (result.type) {
        case 'success':
          // Check if sessionId exists, if not return error
          if (!result.sessionId) {
            reply.code(500);
            return {
              success: false,
              error: 'Failed to spawn session: no session ID returned'
            };
          }
          return {
            success: true,
            sessionId: result.sessionId,
            approvedNewDirectoryCreation: true
          };
        
        case 'requestToApproveDirectoryCreation':
          reply.code(409); // Conflict - user input needed
          return { 
            success: false,
            requiresUserApproval: true,
            actionRequired: 'CREATE_DIRECTORY',
            directory: result.directory
          };
        
        case 'error':
          reply.code(500);
          return { 
            success: false,
            error: result.errorMessage
          };
      }
    });

    // Emulator control endpoints (unified envelope + per-action routes)
    const dispatchEmulatorControl = async (
      payload: unknown,
      reply: { code: (statusCode: number) => unknown },
      remote?: { machine: string; timeoutMs?: number },
    ): Promise<EmulatorControlResponse> => {
      if (remote) {
        if (!onRemoteEmulatorControl) {
          reply.code(503);
          return {
            ok: false,
            code: 'unavailable',
            error: 'Remote emulator control is not enabled on this daemon',
          };
        }
        const parsed = EmulatorControlRequestSchema.safeParse(payload);
        if (!parsed.success) {
          reply.code(400);
          return {
            ok: false,
            code: 'invalid_request',
            error: parsed.error.issues
              .map((issue) => `${issue.path.join('.') || 'request'}: ${issue.message}`)
              .join('; '),
          };
        }
        const response = await onRemoteEmulatorControl(remote.machine, parsed.data, remote.timeoutMs);
        if (!response.ok) {
          reply.code(emulatorErrorHttpStatus(response.code));
        }
        return response;
      }

      if (!onEmulatorControl) {
        reply.code(503);
        return {
          ok: false,
          code: 'unavailable',
          error: 'Emulator control is not enabled on this daemon',
        };
      }
      const response = await onEmulatorControl(payload);
      if (!response.ok) {
        reply.code(emulatorErrorHttpStatus(response.code));
      }
      return response;
    };

    app.post('/emulator/control', async (request, reply) => {
      logger.debug('[CONTROL SERVER] Emulator control request');
      const body = request.body;
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        const record = body as Record<string, unknown>;
        const rawMachine = typeof record.machine === 'string' ? record.machine.trim() : '';
        if (rawMachine) {
          const rawTimeout = record.timeoutMs;
          const timeoutMs =
            typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
              ? Math.floor(rawTimeout)
              : undefined;
          return dispatchEmulatorControl(
            { action: record.action, params: record.params },
            reply,
            { machine: rawMachine, timeoutMs },
          );
        }
      }
      return dispatchEmulatorControl(body, reply);
    });

    app.post<{ Params: { action: string } }>('/emulator/:action', async (request, reply) => {
      const rawAction = request.params.action;
      const mappedAction = EMULATOR_ACTION_ROUTE_ALIASES[rawAction];
      if (!mappedAction) {
        reply.code(400);
        return {
          ok: false as const,
          code: 'invalid_request' as const,
          error: `Unknown emulator action "${rawAction}". Expected one of: ${EMULATOR_CONTROL_ACTIONS.join(', ')}.`,
        };
      }
      logger.debug(`[CONTROL SERVER] Emulator action request: ${mappedAction}`);
      const rawParams =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      const rawMachine = typeof rawParams.machine === 'string' ? rawParams.machine.trim() : '';
      if (rawMachine) {
        const { machine: _machine, timeoutMs: rawTimeout, ...params } = rawParams;
        const timeoutMs =
          typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
            ? Math.floor(rawTimeout)
            : undefined;
        return dispatchEmulatorControl(
          { action: mappedAction, params },
          reply,
          { machine: rawMachine, timeoutMs },
        );
      }
      return dispatchEmulatorControl({ action: mappedAction, params: rawParams }, reply);
    });

    // Stop daemon
    typed.post('/stop', {
      schema: {
        response: {
          200: z.object({
            status: z.string()
          })
        }
      }
    }, async () => {
      logger.debug('[CONTROL SERVER] Stop daemon request received');

      // Give time for response to arrive
      setTimeout(() => {
        logger.debug('[CONTROL SERVER] Triggering daemon shutdown');
        requestShutdown();
      }, 50);

      return { status: 'stopping' };
    });

    app.listen({ port: 0, host: '127.0.0.1' }, (err, address) => {
      if (err) {
        logger.debug('[CONTROL SERVER] Failed to start:', err);
        throw err;
      }

      const port = parseInt(address.split(':').pop()!);
      logger.debug(`[CONTROL SERVER] Started on port ${port}`);

      resolve({
        port,
        server: app.server,
        stop: async () => {
          logger.debug('[CONTROL SERVER] Stopping server');
          await app.close();
          logger.debug('[CONTROL SERVER] Server stopped');
        }
      });
    });
  });
}