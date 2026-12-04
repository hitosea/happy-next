import { Platform } from 'react-native';
import { Directory, File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { downloadFileName } from '@/components/FilePreview/downloadFile';
import { Modal } from '@/modal';
import { getExtensionFromMimeType } from '@/utils/fileViewer';
import { t } from '@/text';

function ensureImageExtension(name: string, uri: string, mimeType?: string): string {
    const safeName = downloadFileName(name);
    if (/\.[a-z0-9]{2,5}$/i.test(safeName)) {
        return safeName;
    }

    const dataMime = uri.startsWith('data:')
        ? uri.slice(5, uri.indexOf(';')).trim().toLowerCase()
        : undefined;
    const effectiveMime = mimeType || dataMime;
    if (effectiveMime) {
        return `${safeName}.${getExtensionFromMimeType(effectiveMime)}`;
    }

    try {
        const pathname = new URL(uri).pathname;
        const match = pathname.match(/\.([a-z0-9]{2,5})$/i);
        if (match) {
            return `${safeName}.${match[1].toLowerCase()}`;
        }
    } catch {
        // Non-URL local file path; inspect raw suffix below.
    }

    const pathMatch = uri.split('?')[0]?.match(/\.([a-z0-9]{2,5})$/i);
    if (pathMatch) {
        return `${safeName}.${pathMatch[1].toLowerCase()}`;
    }

    return `${safeName}.png`;
}

function decodeDataUri(uri: string): Uint8Array {
    const comma = uri.indexOf(',');
    if (comma < 0) throw new Error('Invalid data URI');
    const header = uri.slice(0, comma);
    const body = uri.slice(comma + 1);
    if (header.includes(';base64')) {
        const binary = atob(body);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
    }
    return new TextEncoder().encode(decodeURIComponent(body));
}

/** Hands an image to the system share sheet (native) or opens/downloads it (web). */
export async function shareImage(uri: string, name: string, mimeType?: string): Promise<void> {
    const fileName = ensureImageExtension(name, uri, mimeType);
    if (Platform.OS === 'web') {
        if (uri.startsWith('data:') && typeof document !== 'undefined') {
            const link = document.createElement('a');
            link.href = uri;
            link.download = fileName;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            return;
        }
        window.open(uri, '_blank');
        return;
    }

    const directory = new Directory(Paths.cache, `share-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    try {
        if (!(await Sharing.isAvailableAsync())) throw new Error('Sharing unavailable');
        directory.create();
        const target = new File(directory, fileName);
        if (uri.startsWith('http://') || uri.startsWith('https://')) {
            await File.downloadFileAsync(uri, target);
        } else if (uri.startsWith('data:')) {
            target.write(decodeDataUri(uri));
        } else {
            new File(uri).copy(target);
        }
        await Sharing.shareAsync(target.uri, { dialogTitle: fileName });
    } catch (error) {
        console.warn('Failed to share image:', error);
        Modal.alert(t('common.error'), t('files.preview.downloadFailed'));
    } finally {
        try {
            if (directory.exists) directory.delete();
        } catch {
            // Temporary cache is safe to remove later.
        }
    }
}
