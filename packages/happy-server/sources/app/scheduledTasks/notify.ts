import { db } from '@/storage/db';
import { warn } from '@/utils/log';

/** Turns an HTTP error answer into a rejection, so it is logged like a network failure. */
function rejectUnlessOk(response: Response): void {
    if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
    }
}

export type ScheduledTaskErrorNotifyStatus = 'failed' | 'timed_out' | 'skipped_offline';

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const OPPO_PUSH_CATEGORY = 'TODO';
const MAX_PUSH_DEVICES = 100;

export function shouldSendScheduledTaskErrorPush(notifyPolicy: string | null | undefined): boolean {
    return notifyPolicy === 'always' || notifyPolicy === 'on_error';
}

function buildErrorPushCopy(status: ScheduledTaskErrorNotifyStatus): { title: string; body: string } {
    switch (status) {
        case 'timed_out':
            return {
                title: 'Scheduled Task Timed Out',
                body: 'A scheduled task timed out before finishing. Open Scheduled Tasks for details.',
            };
        case 'skipped_offline':
            return {
                title: 'Scheduled Task Skipped',
                body: 'A scheduled task was skipped because the target machine was offline.',
            };
        case 'failed':
        default:
            return {
                title: 'Scheduled Task Failed',
                body: 'A scheduled task failed to run. Open Scheduled Tasks for details.',
            };
    }
}

/**
 * Best-effort server-side push notification when a scheduled task ends abnormally
 * (failed, timed out, or skipped offline) and the task's `notifyPolicy` is `on_error` or `always`.
 * Never throws so scheduler ticks and HTTP handlers are unaffected by push provider outages.
 */
export async function sendScheduledTaskErrorPush(params: {
    accountId: string;
    taskId: string;
    runId: string;
    notifyPolicy: string | null | undefined;
    status: ScheduledTaskErrorNotifyStatus;
    sessionId?: string | null;
}): Promise<void> {
    if (!shouldSendScheduledTaskErrorPush(params.notifyPolicy)) {
        return;
    }

    try {
        if (!db.accountPushToken?.findMany) {
            return;
        }
        const tokens = await db.accountPushToken.findMany({
            where: { accountId: params.accountId },
            orderBy: { updatedAt: 'desc' },
            take: MAX_PUSH_DEVICES,
            select: { token: true, provider: true },
        });
        if (!tokens || tokens.length === 0) {
            return;
        }

        const { title, body } = buildErrorPushCopy(params.status);
        const data: Record<string, unknown> = {
            type: 'scheduled_task',
            taskId: params.taskId,
            runId: params.runId,
            status: params.status,
            ...(params.sessionId ? { sessionId: params.sessionId } : {}),
        };

        const expoTokens = tokens.filter((t) => t.provider === 'expo').map((t) => t.token);
        const dooPushTokens = tokens.filter((t) => t.provider === 'doopush').map((t) => t.token);

        const deliveries: Promise<unknown>[] = [];

        if (expoTokens.length > 0) {
            deliveries.push(
                fetch(EXPO_PUSH_URL, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Accept: 'application/json',
                    },
                    signal: AbortSignal.timeout(10_000),
                    body: JSON.stringify(
                        expoTokens.map((to) => ({
                            to,
                            title,
                            body,
                            sound: 'default',
                            data,
                        })),
                    ),
                }).then(rejectUnlessOk).catch((error) => {
                    warn(
                        { module: 'scheduled-task-notify', taskId: params.taskId, runId: params.runId },
                        `Expo push failed: ${error instanceof Error ? error.message : String(error)}`,
                    );
                }),
            );
        }

        const appId = process.env.DOOPUSH_APP_ID?.trim();
        const appSecret = process.env.DOOPUSH_APP_SECRET?.trim();
        if (dooPushTokens.length > 0 && appId && appSecret) {
            const baseURL = (process.env.DOOPUSH_BASE_URL?.trim() || 'https://doopush.com/api/v1').replace(/\/+$/, '');
            deliveries.push(
                fetch(`${baseURL}/apps/${encodeURIComponent(appId)}/push/batch`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${appSecret}`,
                    },
                    signal: AbortSignal.timeout(10_000),
                    body: JSON.stringify({
                        title,
                        content: body,
                        device_ids: dooPushTokens,
                        payload: {
                            action: 'open_page',
                            data: JSON.stringify(data),
                            oppo: { category: OPPO_PUSH_CATEGORY },
                        },
                    }),
                }).then(rejectUnlessOk).catch((error) => {
                    warn(
                        { module: 'scheduled-task-notify', taskId: params.taskId, runId: params.runId },
                        `DooPush failed: ${error instanceof Error ? error.message : String(error)}`,
                    );
                }),
            );
        }

        if (deliveries.length > 0) {
            await Promise.all(deliveries);
        }
    } catch (error) {
        warn(
            { module: 'scheduled-task-notify', taskId: params.taskId, runId: params.runId },
            `Failed to send error push: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
}
