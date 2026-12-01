import { Platform } from 'react-native';
import { LocalImage } from '@/components/ImagePreview';
import { ImageContent } from './typesRaw';

const IMAGE_UPLOAD_TIMEOUT_MS = 60_000;
const DEFAULT_UPLOAD_CONCURRENCY = 4;

/**
 * Uploads a chat image to the server and returns the image content for message.
 *
 * Handles different environments:
 * - Web: Fetches URI and converts to Blob
 * - Native: Uses React Native's FormData format with { uri, name, type }
 */
export async function uploadChatImage(
    sessionId: string,
    image: LocalImage,
    token: string,
    apiUrl: string
): Promise<ImageContent> {
    const formData = new FormData();
    const extension = image.mimeType === 'image/png' ? 'png' : 'jpg';
    const filename = `image.${extension}`;

    if (Platform.OS === 'web') {
        // Web: fetch the URI and convert to blob
        const response = await fetch(image.uri);
        const blob = await response.blob();
        formData.append('file', blob, filename);
    } else {
        // Native: use React Native's FormData format
        formData.append('file', {
            uri: image.uri,
            name: filename,
            type: image.mimeType,
        } as any);
    }

    formData.append('sessionId', sessionId);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), IMAGE_UPLOAD_TIMEOUT_MS);
    let response: Response;
    try {
        response = await fetch(`${apiUrl}/v1/chat/upload-image`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`,
            },
            body: formData,
            signal: controller.signal,
        });
    } finally {
        clearTimeout(timeout);
    }

    if (!response.ok) {
        throw new Error(`Upload failed: ${response.status}`);
    }

    const result = await response.json();
    if (!result.success) {
        throw new Error(result.error || 'Upload failed');
    }

    return {
        type: 'image',
        url: result.data.url,
        width: result.data.width,
        height: result.data.height,
        mimeType: result.data.mimeType,
        thumbhash: result.data.thumbhash,
    };
}

/**
 * Uploads multiple chat images with bounded concurrency while preserving their original order.
 */
export async function uploadChatImages(
    sessionId: string,
    images: LocalImage[],
    token: string,
    apiUrl: string,
    options: {
        concurrency?: number;
        uploadOne?: typeof uploadChatImage;
    } = {},
): Promise<ImageContent[]> {
    if (images.length === 0) return [];

    const uploadOne = options.uploadOne ?? uploadChatImage;
    const concurrency = Math.max(1, Math.min(options.concurrency ?? DEFAULT_UPLOAD_CONCURRENCY, images.length));
    const results = new Array<ImageContent>(images.length);
    let nextIndex = 0;

    const workers = Array.from({ length: concurrency }, async () => {
        while (true) {
            const index = nextIndex++;
            if (index >= images.length) return;
            results[index] = await uploadOne(sessionId, images[index]!, token, apiUrl);
        }
    });

    await Promise.all(workers);
    return results;
}
