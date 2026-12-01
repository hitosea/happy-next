import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configuration } from '@/configuration';
import { decodeBase64, decryptWithDataKey, encodeBase64, encryptWithDataKey } from '@/api/encryption';
import {
    ManualTriggerEnvelopeSchema,
    matchesScheduledSlot,
    ScheduledRunResultEnvelopeSchema,
    ScheduledTaskEnvelopeSchema,
    SEALED_ENVELOPE_PATTERN,
    type ManualTriggerEnvelope,
    type ScheduledRunResultEnvelope,
    type ScheduledTaskDispatchPayload,
    type ScheduledTaskEnvelope,
} from 'happy-wire';

const SEALED_PREFIX = 'e2e1:';
const MANUAL_TRIGGER_MAX_AGE_MS = 5 * 60_000;
const CLOCK_SKEW_TOLERANCE_MS = 2 * 60_000;
const SEEN_RETENTION_MS = 35 * 24 * 60 * 60 * 1000;

export function isSealedValue(value: unknown): value is string {
    return typeof value === 'string' && SEALED_ENVELOPE_PATTERN.test(value);
}

export function sealScheduledTask(envelope: ScheduledTaskEnvelope, key: Uint8Array): string {
    return SEALED_PREFIX + encodeBase64(encryptWithDataKey(envelope, key));
}

export function openScheduledTask(sealed: unknown, key: Uint8Array): ScheduledTaskEnvelope | null {
    if (!isSealedValue(sealed)) return null;
    try {
        const raw = decryptWithDataKey(decodeBase64(sealed.slice(SEALED_PREFIX.length)), key);
        const parsed = ScheduledTaskEnvelopeSchema.safeParse(raw);
        return parsed.success ? parsed.data : null;
    } catch {
        return null;
    }
}

export function sealManualTrigger(envelope: ManualTriggerEnvelope, key: Uint8Array): string {
    return SEALED_PREFIX + encodeBase64(encryptWithDataKey(envelope, key));
}

export function openManualTrigger(sealed: unknown, key: Uint8Array): ManualTriggerEnvelope | null {
    if (!isSealedValue(sealed)) return null;
    try {
        const raw = decryptWithDataKey(decodeBase64(sealed.slice(SEALED_PREFIX.length)), key);
        const parsed = ManualTriggerEnvelopeSchema.safeParse(raw);
        return parsed.success ? parsed.data : null;
    } catch {
        return null;
    }
}

export function sealScheduledRunResult(result: ScheduledRunResultEnvelope, key: Uint8Array): string {
    return SEALED_PREFIX + encodeBase64(encryptWithDataKey(result, key));
}

export function openScheduledRunResult(sealed: unknown, key: Uint8Array): ScheduledRunResultEnvelope | null {
    if (!isSealedValue(sealed)) return null;
    try {
        const raw = decryptWithDataKey(decodeBase64(sealed.slice(SEALED_PREFIX.length)), key);
        const parsed = ScheduledRunResultEnvelopeSchema.safeParse(raw);
        return parsed.success ? parsed.data : null;
    } catch {
        return null;
    }
}

interface SeenStore {
    /** Map of dedup key (`manual:<sealId>` or `slot:<taskId>:<iso>`) -> claimed timestamp ms */
    entries: Record<string, number>;
    /** Map of `taskId` -> last claimed scheduledFor ms (for interval spacing check) */
    lastIntervalByTask: Record<string, number>;
}

function readSeenStore(filePath: string): SeenStore {
    if (!existsSync(filePath)) {
        return { entries: {}, lastIntervalByTask: {} };
    }
    try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        return {
            entries: parsed && typeof parsed.entries === 'object' ? parsed.entries : {},
            lastIntervalByTask: parsed && typeof parsed.lastIntervalByTask === 'object' ? parsed.lastIntervalByTask : {},
        };
    } catch {
        return { entries: {}, lastIntervalByTask: {} };
    }
}

function writeSeenStore(filePath: string, store: SeenStore): void {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(store), { mode: 0o600 });
    renameSync(tmp, filePath);
}

export type ScheduledTaskEnvelopeOpener = ReturnType<typeof createScheduledTaskEnvelopeOpener>;

/**
 * Opens and validates a dispatched scheduled task envelope on the target machine daemon,
 * refusing anything the server forged, redirected to another machine, replayed, or fired
 * outside the sealed schedule window.
 */
export function createScheduledTaskEnvelopeOpener(opts: {
    loadKey: () => Promise<Uint8Array>;
    machineId: string;
    seenFile?: string;
    now?: () => number;
}) {
    const seenFile = opts.seenFile ?? join(configuration.happyHomeDir, 'scheduled-task-seals.json');
    const nowFn = opts.now ?? (() => Date.now());

    const prune = (store: SeenStore, nowMs: number) => {
        for (const [k, ts] of Object.entries(store.entries)) {
            if (nowMs - ts > SEEN_RETENTION_MS) {
                delete store.entries[k];
            }
        }
        for (const [k, ts] of Object.entries(store.lastIntervalByTask)) {
            if (nowMs - ts > SEEN_RETENTION_MS) {
                delete store.lastIntervalByTask[k];
            }
        }
    };

    return {
        async open(payload: ScheduledTaskDispatchPayload): Promise<ScheduledTaskEnvelope> {
            const key = await opts.loadKey();
            const envelope = openScheduledTask(payload.sealedPayload, key);
            if (!envelope) {
                throw new Error('Scheduled task refused: envelope is not sealed with this account key');
            }
            if (envelope.taskId !== payload.taskId) {
                throw new Error('Scheduled task refused: taskId does not match sealed envelope');
            }
            if (envelope.machineId !== opts.machineId) {
                throw new Error('Scheduled task refused: envelope is sealed for a different machine');
            }

            const nowMs = nowFn();
            const store = readSeenStore(seenFile);
            prune(store, nowMs);

            if (payload.triggerType === 'manual') {
                if (!payload.manualTriggerSeal) {
                    throw new Error('Scheduled task refused: manual trigger requires manualTriggerSeal');
                }
                const manual = openManualTrigger(payload.manualTriggerSeal, key);
                if (!manual) {
                    throw new Error('Scheduled task refused: invalid manualTriggerSeal');
                }
                if (manual.taskId !== envelope.taskId || manual.machineId !== opts.machineId) {
                    throw new Error('Scheduled task refused: manualTriggerSeal target mismatch');
                }
                if (manual.createdAt > nowMs + CLOCK_SKEW_TOLERANCE_MS) {
                    throw new Error('Scheduled task refused: manualTriggerSeal timestamp is in the future');
                }
                if (nowMs - manual.createdAt > MANUAL_TRIGGER_MAX_AGE_MS) {
                    throw new Error('Scheduled task refused: manualTriggerSeal has expired');
                }
                const dedupKey = `manual:${manual.sealId}`;
                if (store.entries[dedupKey]) {
                    throw new Error('Scheduled task refused: manualTriggerSeal was already used');
                }
                store.entries[dedupKey] = nowMs;
                writeSeenStore(seenFile, store);
                return envelope;
            }

            // Scheduled or catch_up trigger: verify slot matches the sealed schedule
            const scheduledFor = new Date(payload.scheduledFor);
            if (Number.isNaN(scheduledFor.getTime())) {
                throw new Error('Scheduled task refused: invalid scheduledFor timestamp');
            }
            if (!matchesScheduledSlot(envelope.schedule, envelope.timezone, scheduledFor)) {
                throw new Error('Scheduled task refused: scheduledFor does not match sealed schedule');
            }
            const scheduledMs = scheduledFor.getTime();
            if (scheduledMs > nowMs + CLOCK_SKEW_TOLERANCE_MS) {
                throw new Error('Scheduled task refused: scheduledFor is in the future');
            }
            const maxAgeMs = envelope.offlinePolicy === 'catch_up'
                ? Math.max(CLOCK_SKEW_TOLERANCE_MS, envelope.offlineGraceSec * 1000) + 60_000
                : CLOCK_SKEW_TOLERANCE_MS + 60_000;
            if (nowMs - scheduledMs > maxAgeMs) {
                throw new Error('Scheduled task refused: scheduledFor is outside the allowed execution window');
            }

            if (envelope.schedule.kind === 'interval') {
                const lastMs = store.lastIntervalByTask[envelope.taskId];
                const minGapMs = (envelope.schedule.everyMinutes - 1) * 60_000;
                if (typeof lastMs === 'number' && Math.abs(scheduledMs - lastMs) < minGapMs) {
                    throw new Error('Scheduled task refused: interval run fired too soon');
                }
            }

            const slotKey = `slot:${envelope.taskId}:${scheduledFor.toISOString()}`;
            if (store.entries[slotKey]) {
                throw new Error('Scheduled task refused: schedule slot was already executed');
            }

            store.entries[slotKey] = nowMs;
            if (envelope.schedule.kind === 'interval') {
                store.lastIntervalByTask[envelope.taskId] = scheduledMs;
            }
            writeSeenStore(seenFile, store);

            return envelope;
        },
    };
}
