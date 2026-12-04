import {
    getSendFileSharedFiles,
    isSendFileToolName,
    localImagePathFromMarkdownUrl,
    showsAsImage,
    type SharedFile,
    type SharedImage,
} from 'happy-wire';
import type { Message } from '@/sync/typesMessage';
import { shouldHideMessageInChatList } from './chatListVisibility';
import { userTextPresentation } from './messageCollapse';
import { parseMarkdown } from './markdown/parseMarkdown';

export type SessionGalleryImage =
    | {
        key: string;
        messageId: string;
        kind: 'url';
        uri: string;
        name: string;
        mimeType?: string;
    }
    | {
        key: string;
        messageId: string;
        kind: 'shared';
        file: SharedFile;
        name: string;
    };

export type SessionGalleryTarget =
    | {
        kind: 'upload';
        messageId: string;
        index: number;
        uri: string;
        mimeType?: string;
    }
    | {
        kind: 'send';
        messageId: string;
        index: number;
        file: SharedFile;
    }
    | {
        kind: 'markdown-shared';
        messageId: string;
        slot: string;
        file: SharedFile;
    }
    | {
        kind: 'markdown-url';
        messageId: string;
        slot: string;
        url: string;
        alt?: string;
    };

function mightContainMarkdownImage(text: string): boolean {
    return text.includes('![') || /<img\b/i.test(text);
}

/** Pick a reasonable file name for a non-shared image URL (uploaded or markdown remote image). */
export function inferImageFileName(uri: string, fallbackLabel?: string, mimeType?: string): string {
    if (uri && !uri.startsWith('data:')) {
        try {
            const pathname = new URL(uri).pathname;
            const rawName = decodeURIComponent(pathname.split('/').pop() ?? '').trim();
            if (rawName && /\.[a-z0-9]{2,5}$/i.test(rawName)) {
                return rawName;
            }
        } catch {
            // Fall back below for non-URL strings.
        }
    }

    const cleanLabel = fallbackLabel?.trim();
    if (cleanLabel) {
        return cleanLabel;
    }

    if (mimeType === 'image/jpeg') return 'image.jpg';
    if (mimeType === 'image/gif') return 'image.gif';
    if (mimeType === 'image/webp') return 'image.webp';
    return 'image.png';
}

export function sessionGalleryKeyForTarget(target: SessionGalleryTarget): string {
    switch (target.kind) {
        case 'upload':
            return `${target.messageId}:upload:${target.index}`;
        case 'send':
            return `${target.messageId}:send:${target.index}:${target.file.path}`;
        case 'markdown-shared':
        case 'markdown-url':
            return `${target.messageId}:md:${target.slot}`;
    }
}

function collectMarkdownImages(
    messageId: string,
    markdown: string,
    sharedImages: readonly SharedImage[] | undefined,
    out: SessionGalleryImage[],
): void {
    if (!mightContainMarkdownImage(markdown)) return;

    const bySrc = sharedImages && sharedImages.length > 0
        ? new Map(sharedImages.map((img) => [img.src, img]))
        : null;

    const addImage = (url: string, alt: string, slot: string) => {
        const localPath = localImagePathFromMarkdownUrl(url);
        if (localPath) {
            const shared = bySrc?.get(localPath);
            if (shared && showsAsImage(shared)) {
                out.push({
                    key: `${messageId}:md:${slot}`,
                    messageId,
                    kind: 'shared',
                    file: shared,
                    name: shared.name,
                });
            }
            return;
        }
        out.push({
            key: `${messageId}:md:${slot}`,
            messageId,
            kind: 'url',
            uri: url,
            name: inferImageFileName(url, alt),
        });
    };

    const blocks = parseMarkdown(markdown);
    blocks.forEach((block, blockIndex) => {
        if (block.type === 'image') {
            addImage(block.url, block.alt, `${blockIndex}`);
        } else if (block.type === 'text') {
            block.content.forEach((span, spanIndex) => {
                if (span.imageUrl) {
                    addImage(span.imageUrl, span.text, `${blockIndex}:${spanIndex}`);
                }
            });
        }
    });
}

/**
 * Collects all images rendered in the loaded chat messages in chronological order (oldest -> newest),
 * matching the visual top-to-bottom order of the conversation.
 *
 * `messages` is expected in the store's newest-first order (index 0 = newest).
 */
export function collectSessionGalleryImages(
    messages: readonly Message[],
    options: { showThinkingMessages: boolean },
): SessionGalleryImage[] {
    const result: SessionGalleryImage[] = [];

    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i]!;
        if (shouldHideMessageInChatList(message, options.showThinkingMessages)) {
            continue;
        }

        if (message.kind === 'user-text') {
            const images = message.images ?? [];
            images.forEach((img, index) => {
                result.push({
                    key: `${message.id}:upload:${index}`,
                    messageId: message.id,
                    kind: 'url',
                    uri: img.url,
                    name: inferImageFileName(img.url, undefined, img.mimeType),
                    mimeType: img.mimeType,
                });
            });

            const renderedText = message.displayText || message.text;
            const attachments = message.meta?.attachments ?? [];
            const skipsMarkdown = attachments.length > 0 && !renderedText.trim();
            if (!skipsMarkdown && userTextPresentation(renderedText, message.meta).kind !== 'collapsed') {
                collectMarkdownImages(message.id, renderedText, undefined, result);
            }
            continue;
        }

        if (message.kind === 'agent-text') {
            collectMarkdownImages(message.id, message.text, message.meta?.sharedImages, result);
            continue;
        }

        if (message.kind === 'tool-call') {
            const tool = message.tool;
            if (!tool || !isSendFileToolName(tool.name)) continue;
            const sentFiles = getSendFileSharedFiles(tool.input);
            sentFiles.forEach((file, index) => {
                if (showsAsImage(file)) {
                    result.push({
                        key: `${message.id}:send:${index}:${file.path}`,
                        messageId: message.id,
                        kind: 'shared',
                        file,
                        name: file.name,
                    });
                }
            });
        }
    }

    return result;
}

/** Finds the index of `target` in `items`, falling back to matching by messageId + uri/path. */
export function findSessionGalleryTargetIndex(
    items: readonly SessionGalleryImage[],
    target: SessionGalleryTarget,
): number {
    const exactKey = sessionGalleryKeyForTarget(target);
    const exactIdx = items.findIndex((item) => item.key === exactKey);
    if (exactIdx >= 0) return exactIdx;

    if (target.kind === 'upload') {
        return items.findIndex((item) =>
            item.messageId === target.messageId && item.kind === 'url' && item.uri === target.uri,
        );
    }
    if (target.kind === 'markdown-url') {
        return items.findIndex((item) =>
            item.messageId === target.messageId && item.kind === 'url' && item.uri === target.url,
        );
    }
    return items.findIndex((item) =>
        item.messageId === target.messageId
        && item.kind === 'shared'
        && item.file.path === target.file.path
        && item.file.version === target.file.version,
    );
}

/** Single-item fallback if a tapped image was not present in the collected list. */
export function fallbackGalleryImageForTarget(target: SessionGalleryTarget): SessionGalleryImage {
    const key = sessionGalleryKeyForTarget(target);
    if (target.kind === 'upload') {
        return {
            key,
            messageId: target.messageId,
            kind: 'url',
            uri: target.uri,
            name: inferImageFileName(target.uri, undefined, target.mimeType),
            mimeType: target.mimeType,
        };
    }
    if (target.kind === 'markdown-url') {
        return {
            key,
            messageId: target.messageId,
            kind: 'url',
            uri: target.url,
            name: inferImageFileName(target.url, target.alt),
        };
    }
    return {
        key,
        messageId: target.messageId,
        kind: 'shared',
        file: target.file,
        name: target.file.name,
    };
}
