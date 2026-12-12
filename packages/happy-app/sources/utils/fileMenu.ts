import type { ActionMenuItem } from '@/components/ActionMenu';
import type { Session } from '@/sync/storageTypes';
import { isSessionArchived } from '@/utils/sessionLifecycle';

const fileMenuOrder = [
    'copyRelativePath', 'copyFileName', 'edit', 'history',
    'share', 'download', 'reload', 'delete',
] as const;

export function buildFileMenuItems(
    actions: Partial<Record<typeof fileMenuOrder[number], ActionMenuItem>>
): ActionMenuItem[] {
    return fileMenuOrder.flatMap((key) => actions[key] ? [actions[key]!] : []);
}

export function canMutateFile(
    session: Pick<Session, 'accessLevel' | 'metadata' | 'subsessionStatus'> | null,
    version: 'worktree' | 'index' | 'commit',
    exists: boolean,
    isExternal: boolean = false
): boolean {
    // Shared-session file writes and shell deletion both require admin, not edit.
    // External files outside the session workspace are always read-only.
    return !!session && exists && !isExternal && version === 'worktree' &&
        !isSessionArchived(session) &&
        (!session.accessLevel || session.accessLevel === 'admin');
}

export function canShareFileText(text: string, platform: string, webShareAvailable: boolean): boolean {
    return text.length > 0 && (platform !== 'web' || webShareAvailable);
}
