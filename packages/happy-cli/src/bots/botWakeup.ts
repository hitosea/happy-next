import type { BotLifecycleDigest } from 'happy-wire';

export interface BotWakeupEvent {
    type: 'bot-wakeup';
    botId: string;
    hostMachineId: string | null;
    homeSessionId: string | null;
    reason: 'lifecycle' | 'item_event' | 'soft_takeover' | 'manual';
    digests: BotLifecycleDigest[];
    itemEvents?: Array<{ itemId: string; eventId: string; kind: string }>;
}

/**
 * Formats a server `bot-wakeup` ephemeral event into a compact, injection-safe
 * wakeup prompt delivered to the Bot's Home Session.
 * Never embeds raw untrusted conversation transcripts; instructs the Bot to
 * inspect via `session_read` on demand and reply `NO_REPLY` if no action is needed.
 */
export function formatBotWakeupPrompt(event: BotWakeupEvent): string {
    const lines: string[] = [
        `[BOT WAKEUP · reason=${event.reason}]`,
    ];

    if (event.digests.length > 0) {
        lines.push('Session lifecycle digests (inspect via session_read if needed):');
        for (const digest of event.digests) {
            const countTag = digest.coalescedCount && digest.coalescedCount > 1
                ? ` x${digest.coalescedCount}`
                : '';
            const hintTag = digest.summaryHint ? ` — ${digest.summaryHint}` : '';
            lines.push(
                `- session=${digest.sessionId} event=${digest.event}${countTag} mode=${digest.mode} manageState=${digest.manageState} seq=${digest.seq}${hintTag}`,
            );
        }
    }

    if (event.itemEvents && event.itemEvents.length > 0) {
        lines.push('Item events requiring your attention (check via bot_item):');
        for (const itemEvent of event.itemEvents) {
            lines.push(`- item=${itemEvent.itemId} event=${itemEvent.eventId} kind=${itemEvent.kind}`);
        }
    }

    lines.push('If no action or message to the user is needed, respond with exactly NO_REPLY.');
    return lines.join('\n');
}
