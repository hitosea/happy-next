import { z } from 'zod';
import { ORCHESTRATOR_PROVIDERS } from './common';

const orchestratorTargetTypeSchema = z.preprocess(
  (value) => (value === 'machine' ? 'machine_id' : value),
  z.enum(['current_machine', 'machine_id']),
);

const orchestratorTaskSchema = z.object({
  taskKey: z.string().min(1).max(128).optional(),
  title: z.string().min(1).max(256).optional(),
  provider: z.enum(ORCHESTRATOR_PROVIDERS),
  model: z.string().min(1).max(128).optional(),
  prompt: z.string().min(1).max(65536),
  workingDirectory: z.string().max(512).optional(),
  dependsOn: z.array(z.string().min(1).max(128)).max(31).optional(),
  retry: z.object({
    maxAttempts: z.number().int().min(1).max(10).optional(),
    backoffMs: z.number().int().min(0).max(24 * 60 * 60 * 1000).optional(),
  }).optional(),
  target: z.object({
    type: orchestratorTargetTypeSchema,
    machineId: z.string().optional(),
  }).optional(),
  metadata: z.record(z.string(), z.string()).optional(),
});

export const ORCHESTRATOR_SUBMIT_INPUT_SCHEMA = {
  title: z.string().min(1).max(256),
  tasks: z.array(orchestratorTaskSchema).min(1).max(32),
  maxConcurrency: z.number().int().min(1).max(8).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  controllerSessionId: z.string().optional(),
};

export const ORCHESTRATOR_EXEC_INPUT_SCHEMA = {
  command: z.string().min(1).max(32_000),
  machineIds: z.array(z.string().min(1).max(128)).min(1).max(32).optional(),
  allOnline: z.boolean().optional(),
  workingDirectory: z.string().max(512).optional(),
  timeoutMs: z.number().int().min(1000).max(2 ** 31 - 1).optional(),
  waitMs: z.number().int().min(0).max(50_000).optional(),
  maxConcurrency: z.number().int().min(1).max(32).optional(),
  title: z.string().min(1).max(256).optional(),
};

export const ORCHESTRATOR_TRANSFER_INPUT_SCHEMA = {
  fromMachineId: z.string().min(1).max(128),
  fromPath: z.string().min(1).max(4096),
  toMachineIds: z.array(z.string().min(1).max(128)).min(1).max(32).optional(),
  allOnline: z.boolean().optional(),
  toPath: z.string().min(1).max(4096),
  overwrite: z.boolean().optional(),
  timeoutMs: z.number().int().min(1000).max(2 ** 31 - 1).optional(),
  waitMs: z.number().int().min(0).max(50_000).optional(),
  title: z.string().min(1).max(256).optional(),
};

export const ORCHESTRATOR_PEND_INPUT_SCHEMA = {
  runId: z.string(),
  taskId: z.string().optional(),
};

export const ORCHESTRATOR_LIST_INPUT_SCHEMA = {
  status: z.enum(['active', 'terminal', 'queued', 'running', 'canceling', 'completed', 'failed', 'cancelled']).optional(),
  limit: z.number().int().min(1).max(50).optional(),
  cursor: z.string().optional(),
};

export const ORCHESTRATOR_CANCEL_INPUT_SCHEMA = {
  runId: z.string(),
  reason: z.string().max(512).optional(),
};

export const ORCHESTRATOR_SEND_MESSAGE_INPUT_SCHEMA = {
  taskId: z.string(),
  message: z.string().min(1).max(65_536),
  controllerSessionId: z.string().optional(),
};
