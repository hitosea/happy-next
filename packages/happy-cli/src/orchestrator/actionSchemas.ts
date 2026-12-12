import { z } from 'zod';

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

export const RUN_READ_INPUT_SCHEMA = {
  runId: z.string().min(1).max(128),
  taskId: z.string().min(1).max(128).optional(),
};

export const RUN_LIST_INPUT_SCHEMA = {
  status: z.enum(['active', 'terminal', 'queued', 'running', 'canceling', 'completed', 'failed', 'cancelled']).optional(),
  limit: z.number().int().min(1).max(50).optional(),
  cursor: z.string().min(1).optional(),
};

export const RUN_CANCEL_INPUT_SCHEMA = {
  runId: z.string().min(1).max(128),
  reason: z.string().max(512).optional(),
};
