import { AuthCredentials } from '@/auth/tokenStorage';
import { getServerUrl } from './serverConfig';
import { FeedResponseSchema, FeedItem, FeedOptions } from './feedTypes';
import { log } from '@/log';
import { backoff } from '@/utils/time';

/**
 * Fetch user's feed with pagination
 */
export async function fetchFeed(
    credentials: AuthCredentials,
    options?: FeedOptions
): Promise<{ items: FeedItem[]; hasMore: boolean }> {
    const API_ENDPOINT = getServerUrl();
    
    return await backoff(async () => {
        const params = new URLSearchParams();
        if (options?.limit) params.set('limit', options.limit.toString());
        if (options?.before) params.set('before', options.before);
        if (options?.after) params.set('after', options.after);
        if (options?.kind) params.set('kind', options.kind);
        if (options?.badge !== undefined) params.set('badge', String(options.badge));
        
        const url = `${API_ENDPOINT}/v1/feed${params.toString() ? `?${params}` : ''}`;
        log.log(`📰 Fetching feed: ${url}`);
        
        const response = await fetch(url, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${credentials.token}`
            }
        });

        if (!response.ok) {
            throw new Error(`Failed to fetch feed: ${response.status}`);
        }

        const data = await response.json();
        const parsed = FeedResponseSchema.safeParse(data);
        
        if (!parsed.success) {
            console.error('Failed to parse feed response:', parsed.error);
            throw new Error('Invalid feed response format');
        }

        // Add counter field from cursor
        const itemsWithCounter: FeedItem[] = parsed.data.items.map(item => ({
            ...item,
            counter: parseInt(item.cursor.substring(2), 10) // Extract counter from cursor format "0-{counter}"
        }));

        return {
            items: itemsWithCounter,
            hasMore: parsed.data.hasMore
        };
    });
}

async function setFeedItemReadState(
    credentials: AuthCredentials,
    itemId: string,
    action: 'read' | 'unread'
): Promise<void> {
    const API_ENDPOINT = getServerUrl();
    const response = await fetch(`${API_ENDPOINT}/v1/feed/${itemId}/${action}`, {
        method: 'PATCH',
        headers: {
            'Authorization': `Bearer ${credentials.token}`
        }
    });
    if (!response.ok) {
        throw new Error(`Failed to mark feed item as ${action}: ${response.status}`);
    }
}

export function markFeedItemRead(
    credentials: AuthCredentials,
    itemId: string
): Promise<void> {
    return setFeedItemReadState(credentials, itemId, 'read');
}

export function markFeedItemUnread(
    credentials: AuthCredentials,
    itemId: string
): Promise<void> {
    return setFeedItemReadState(credentials, itemId, 'unread');
}

export async function deleteFeedItem(
    credentials: AuthCredentials,
    itemId: string
): Promise<void> {
    const API_ENDPOINT = getServerUrl();
    const response = await fetch(`${API_ENDPOINT}/v1/feed/${itemId}`, {
        method: 'DELETE',
        headers: {
            'Authorization': `Bearer ${credentials.token}`
        }
    });
    if (!response.ok) {
        throw new Error(`Failed to delete feed item: ${response.status}`);
    }
}

export async function markAllNoticesRead(
    credentials: AuthCredentials,
    fallbackIds?: string[],
): Promise<void> {
    const API_ENDPOINT = getServerUrl();
    const response = await fetch(`${API_ENDPOINT}/v1/feed/read-all`, {
        method: 'PATCH',
        headers: {
            'Authorization': `Bearer ${credentials.token}`
        }
    });
    if (response.status === 404 && fallbackIds && fallbackIds.length > 0) {
        await Promise.all(fallbackIds.map((id) => markFeedItemRead(credentials, id)));
        return;
    }
    if (!response.ok) {
        throw new Error(`Failed to mark all notices as read: ${response.status}`);
    }
}

export async function deleteReadNotices(
    credentials: AuthCredentials,
    fallbackIds?: string[],
): Promise<void> {
    const API_ENDPOINT = getServerUrl();
    const response = await fetch(`${API_ENDPOINT}/v1/feed/read`, {
        method: 'DELETE',
        headers: {
            'Authorization': `Bearer ${credentials.token}`
        }
    });
    if (response.status === 404 && fallbackIds && fallbackIds.length > 0) {
        await Promise.all(fallbackIds.map((id) => deleteFeedItem(credentials, id)));
        return;
    }
    if (!response.ok) {
        throw new Error(`Failed to delete read notices: ${response.status}`);
    }
}