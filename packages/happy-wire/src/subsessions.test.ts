import { describe, expect, it } from 'vitest';
import {
  MessageMetaSchema,
  SessionSubsessionMetadataSchema,
  SUBSESSION_MAX_DEPTH,
  SubsessionCallbackItemSchema,
} from './index';

describe('subsessions wire schemas', () => {
  it('validates subsession metadata and enforces max depth', () => {
    const parsed = SessionSubsessionMetadataSchema.parse({
      parentSessionId: 'parent-1',
      batchId: 'batch-1',
      batchSize: 3,
      status: 'running',
    });
    expect(parsed.depth).toBe(1);
    expect(parsed.autoCallback).toBe(true);
    expect(SUBSESSION_MAX_DEPTH).toBe(2);

    expect(SessionSubsessionMetadataSchema.safeParse({
      parentSessionId: 'parent-1',
      depth: SUBSESSION_MAX_DEPTH,
    }).success).toBe(true);

    expect(SessionSubsessionMetadataSchema.safeParse({
      parentSessionId: 'parent-1',
      depth: SUBSESSION_MAX_DEPTH + 1,
    }).success).toBe(false);
  });

  it('validates callback ledger items with optional batch progress', () => {
    const item = SubsessionCallbackItemSchema.parse({
      subsessionId: 'child-1',
      parentSessionId: 'parent-1',
      batchId: 'batch-1',
      status: 'completed',
      sealedSummary: 'enc:abc',
      endedAt: '2026-12-12T10:00:00.000Z',
      batchProgress: {
        batchId: 'batch-1',
        total: 3,
        completed: 1,
        failed: 0,
        stopped: 0,
        running: 2,
      },
    });
    expect(item.batchProgress?.running).toBe(2);
  });

  it('accepts subsessionCallback metadata in MessageMetaSchema', () => {
    const meta = MessageMetaSchema.parse({
      subsessionCallback: {
        subsessionId: 'child-1',
        subsessionTitle: 'Inspect auth module',
        status: 'completed',
        batchId: 'batch-1',
        batchCompleted: 2,
        batchTotal: 3,
      },
    });
    expect(meta.subsessionCallback?.subsessionId).toBe('child-1');

    const awaitingMeta = MessageMetaSchema.parse({
      subsessionCallback: {
        subsessionId: 'child-1',
        subsessionTitle: 'Inspect auth module',
        status: 'awaiting_approval',
      },
    });
    expect(awaitingMeta.subsessionCallback?.status).toBe('awaiting_approval');
  });

  it('validates awaiting_approval status in metadata and callback items', () => {
    const meta = SessionSubsessionMetadataSchema.parse({
      parentSessionId: 'parent-1',
      status: 'awaiting_approval',
    });
    expect(meta.status).toBe('awaiting_approval');

    const item = SubsessionCallbackItemSchema.parse({
      subsessionId: 'child-1',
      parentSessionId: 'parent-1',
      status: 'awaiting_approval',
      sealedSummary: 'enc:approval',
      endedAt: '2026-12-12T10:01:00.000Z',
    });
    expect(item.status).toBe('awaiting_approval');
  });
});
