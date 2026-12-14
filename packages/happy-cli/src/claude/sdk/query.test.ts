import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { Query } from './query';

function createTestQuery() {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const written: any[] = [];

    stdin.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString('utf8').split('\n')) {
            if (line.trim()) {
                written.push(JSON.parse(line));
            }
        }
    });

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve;
    });

    const query = new Query(stdin, stdout, exitPromise);

    const emit = (frame: Record<string, unknown>) => {
        stdout.write(JSON.stringify(frame) + '\n');
    };

    const close = () => {
        stdout.end();
        resolveExit();
    };

    return { query, written, emit, close };
}

describe('Query.getUsage', () => {
    it('returns an explicit error (not legacy cliTooOld) when initialize times out', async () => {
        const { query, close } = createTestQuery();

        const result = await query.getUsage(50);

        expect(result).toEqual({
            supported: false,
            initialize: null,
            usage: null,
            error: 'Claude CLI initialize timed out or failed',
        });

        close();
    });

    it('returns an explicit error when initialize fails with a control error response', async () => {
        const { query, written, emit, close } = createTestQuery();

        const usagePromise = query.getUsage(2000);
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(written).toHaveLength(1);
        emit({
            type: 'control_response',
            response: {
                request_id: written[0].request_id,
                subtype: 'error',
                error: 'boom',
            },
        });

        const result = await usagePromise;
        expect(result).toEqual({
            supported: false,
            initialize: null,
            usage: null,
            error: 'Claude CLI initialize timed out or failed',
        });

        close();
    });

    it('returns supported: false without error when initialize succeeds without get_usage_detached_v1', async () => {
        const { query, written, emit, close } = createTestQuery();

        const usagePromise = query.getUsage(2000);
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(written).toHaveLength(1);
        emit({
            type: 'control_response',
            response: {
                request_id: written[0].request_id,
                subtype: 'success',
                response: {
                    commands: [],
                    capabilities: ['ui_surface_v1'],
                },
            },
        });

        const result = await usagePromise;
        expect(result).toEqual({
            supported: false,
            initialize: {
                commands: [],
                capabilities: ['ui_surface_v1'],
            },
            usage: null,
        });

        close();
    });
});
