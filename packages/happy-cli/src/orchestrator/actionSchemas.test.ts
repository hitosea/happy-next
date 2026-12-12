import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ORCHESTRATOR_EXEC_INPUT_SCHEMA,
  ORCHESTRATOR_TRANSFER_INPUT_SCHEMA,
  RUN_CANCEL_INPUT_SCHEMA,
  RUN_LIST_INPUT_SCHEMA,
  RUN_READ_INPUT_SCHEMA,
} from './actionSchemas';

describe('exec, transfer, and run action schemas', () => {
  it('validates exec input shape', () => {
    const execSchema = z.object(ORCHESTRATOR_EXEC_INPUT_SCHEMA);
    expect(execSchema.parse({
      command: 'uptime',
      allOnline: true,
      waitMs: 10_000,
    })).toEqual({
      command: 'uptime',
      allOnline: true,
      waitMs: 10_000,
    });
  });

  it('validates transfer input shape', () => {
    const transferSchema = z.object(ORCHESTRATOR_TRANSFER_INPUT_SCHEMA);
    expect(transferSchema.parse({
      fromMachineId: 'current',
      fromPath: '/tmp/a',
      toMachineIds: ['m-2'],
      toPath: '/tmp/b',
      overwrite: true,
    })).toEqual({
      fromMachineId: 'current',
      fromPath: '/tmp/a',
      toMachineIds: ['m-2'],
      toPath: '/tmp/b',
      overwrite: true,
    });
  });

  it('validates run read, list, and cancel input shapes', () => {
    expect(z.object(RUN_READ_INPUT_SCHEMA).parse({ runId: 'run-1', taskId: 'task-2' })).toEqual({
      runId: 'run-1',
      taskId: 'task-2',
    });
    expect(z.object(RUN_LIST_INPUT_SCHEMA).parse({ status: 'running', limit: 10 })).toEqual({
      status: 'running',
      limit: 10,
    });
    expect(z.object(RUN_CANCEL_INPUT_SCHEMA).parse({ runId: 'run-1', reason: 'timeout' })).toEqual({
      runId: 'run-1',
      reason: 'timeout',
    });
  });
});
