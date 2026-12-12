import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ORCHESTRATOR_PEND_INPUT_SCHEMA,
  ORCHESTRATOR_SEND_MESSAGE_INPUT_SCHEMA,
  ORCHESTRATOR_SUBMIT_INPUT_SCHEMA,
} from './actionSchemas';

describe('orchestrator action schemas', () => {
  it('accepts target.type machine alias in submit schema', () => {
    const submitSchema = z.object(ORCHESTRATOR_SUBMIT_INPUT_SCHEMA);
    const parsed = submitSchema.parse({
      title: 'alias test',
      tasks: [
        {
          provider: 'codex',
          model: 'gpt-5.3-codex-medium',
          prompt: 'hello',
          target: {
            type: 'machine',
            machineId: 'machine-1',
          },
        },
      ],
    });

    expect(parsed.tasks[0].target?.type).toBe('machine_id');
  });

  it('validates pend and send message input shapes', () => {
    expect(Object.keys(ORCHESTRATOR_PEND_INPUT_SCHEMA)).toEqual(['runId', 'taskId']);
    expect(z.object(ORCHESTRATOR_SEND_MESSAGE_INPUT_SCHEMA).parse({
      taskId: 'task-1',
      message: 'continue',
    })).toEqual({
      taskId: 'task-1',
      message: 'continue',
    });
  });
});
