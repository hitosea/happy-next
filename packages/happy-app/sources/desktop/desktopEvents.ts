import type { NormalizedMessage } from '@/sync/typesRaw';

export type DesktopMessageEvent = {
    sessionId: string;
    messages: NormalizedMessage[];
};

export type DesktopPermissionRequestEvent = {
    sessionId: string;
    requestId: string;
    toolName: string;
};

export type DesktopFeedNoticeEvent = {
    id: string;
    title: string;
    body: string;
    sessionId?: string | null;
    urgency?: 'normal' | 'urgent';
};

type DesktopMessageListener = (event: DesktopMessageEvent) => void;
type DesktopPermissionRequestListener = (event: DesktopPermissionRequestEvent) => void;
type DesktopFeedNoticeListener = (event: DesktopFeedNoticeEvent) => void;

const messageListeners = new Set<DesktopMessageListener>();
const permissionRequestListeners = new Set<DesktopPermissionRequestListener>();
const feedNoticeListeners = new Set<DesktopFeedNoticeListener>();

export function emitDesktopMessages(event: DesktopMessageEvent): void {
    for (const listener of messageListeners) {
        listener(event);
    }
}

export function subscribeToDesktopMessages(listener: DesktopMessageListener): () => void {
    messageListeners.add(listener);
    return () => messageListeners.delete(listener);
}

export function emitDesktopPermissionRequest(event: DesktopPermissionRequestEvent): void {
    for (const listener of permissionRequestListeners) {
        listener(event);
    }
}

export function subscribeToDesktopPermissionRequests(listener: DesktopPermissionRequestListener): () => void {
    permissionRequestListeners.add(listener);
    return () => permissionRequestListeners.delete(listener);
}

export function emitDesktopFeedNotice(event: DesktopFeedNoticeEvent): void {
    for (const listener of feedNoticeListeners) {
        listener(event);
    }
}

export function subscribeToDesktopFeedNotices(listener: DesktopFeedNoticeListener): () => void {
    feedNoticeListeners.add(listener);
    return () => feedNoticeListeners.delete(listener);
}
