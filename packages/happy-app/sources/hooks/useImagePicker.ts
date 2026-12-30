import * as React from 'react';
import { Platform, Image as NativeImage } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';
import * as ImagePicker from 'expo-image-picker';
import * as ImageManipulator from 'expo-image-manipulator';
import { Modal } from '@/modal';
import { LocalImage } from '@/components/ImagePreview';
import {
    appendWithinLimit,
    isPickerImageAsset,
    isServerSupportedImageType,
    MAX_CHAT_IMAGES,
    normalizeImageMimeType,
} from '@/utils/imageSelection';
import { discardSharedFiles, type SharedFile } from '@/share/sharedContent';

const MAX_DIMENSION = 1568;
const MAX_SIZE_BYTES = 1.5 * 1024 * 1024;
const JPEG_QUALITY = 0.8;
const DEFAULT_MAX_IMAGES = MAX_CHAT_IMAGES;
const COMPRESS_CONCURRENCY = 2;
export const DEFAULT_ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

let nextLocalImageId = 1;
function createLocalImageId(): string {
    return `img-${Date.now()}-${nextLocalImageId++}`;
}

interface PickStartedEvent {
    count: number;
    types?: string[];
}

interface AssetReadyEvent {
    index: number;
    asset: ImagePicker.ImagePickerAsset;
}

interface NativeImagePickerEvents {
    addListener?: (eventName: string, listener: (event: any) => void) => { remove: () => void };
}

const nativeImagePicker = Platform.OS === 'ios'
    ? requireOptionalNativeModule<NativeImagePickerEvents>('ExponentImagePicker')
    : null;

function shouldPassthrough(mimeType: string, width: number, height: number, fileSize?: number): boolean {
    const normalized = normalizeImageMimeType(mimeType);
    if (!isServerSupportedImageType(normalized)) return false;
    if (width <= 0 || height <= 0) return false;
    if (width > MAX_DIMENSION || height > MAX_DIMENSION) return false;
    if (fileSize != null && fileSize > MAX_SIZE_BYTES) return false;
    return true;
}

interface UseImagePickerOptions {
    maxImages?: number;
    maxSizeBytes?: number;
    allowedTypes?: string[];
}

interface UseImagePickerReturn {
    images: LocalImage[];
    /** With `onVideos`, the library also offers videos, which are handed to it rather than added as images. */
    pickFromGallery: (options?: { onVideos?: (videos: ImagePicker.ImagePickerAsset[]) => void }) => Promise<void>;
    pickFromCamera: () => Promise<void>;
    addImageFromUri: (uri: string, mimeType: string) => Promise<void>;
    addImagesFromFiles: (files: File[]) => Promise<void>;
    /** Adds images another app shared, as many as there is room for; returns the rest, to attach as files. */
    addSharedImages: (files: SharedFile[]) => Promise<SharedFile[]>;
    removeImage: (index: number) => void;
    clearImages: () => void;
    initImages: (images: LocalImage[]) => void;
    /** Resolves once every currently selected image has finished background compression/transcoding. */
    waitForImages: () => Promise<LocalImage[]>;
    canAddMore: boolean;
}

/**
 * Compress image with aspect ratio preservation.
 * If either dimension exceeds MAX_DIMENSION, scale down proportionally.
 * Always apply JPEG quality compression.
 *
 * For very large images (>4096px), uses a two-step resize to reduce memory pressure:
 * first halve the dimensions, then resize to the target.
 */
async function compressImage(
    uri: string,
    originalWidth: number,
    originalHeight: number
): Promise<{ uri: string; width: number; height: number }> {
    let currentUri = uri;
    let currentWidth = originalWidth;
    let currentHeight = originalHeight;

    // For very large images (>8192px, e.g. >48MP), do a coarse resize first to reduce memory
    // pressure. Standard 12MP/24MP iPhone photos (4032px / 5712px) resize cleanly in one pass.
    const LARGE_THRESHOLD = 8192;
    if (currentWidth > LARGE_THRESHOLD || currentHeight > LARGE_THRESHOLD) {
        const halfWidth = Math.round(currentWidth / 2);
        const halfHeight = Math.round(currentHeight / 2);
        const preResult = await ImageManipulator.manipulateAsync(
            currentUri,
            [{ resize: { width: halfWidth, height: halfHeight } }],
            { compress: 1, format: ImageManipulator.SaveFormat.JPEG }
        );
        currentUri = preResult.uri;
        currentWidth = preResult.width;
        currentHeight = preResult.height;
    }

    const actions: ImageManipulator.Action[] = [];

    // Resize to fit within MAX_DIMENSION if still needed
    if (currentWidth > 0 && currentHeight > 0 && (currentWidth > MAX_DIMENSION || currentHeight > MAX_DIMENSION)) {
        const scale = Math.min(MAX_DIMENSION / currentWidth, MAX_DIMENSION / currentHeight);
        const newWidth = Math.round(currentWidth * scale);
        const newHeight = Math.round(currentHeight * scale);
        actions.push({ resize: { width: newWidth, height: newHeight } });
    }

    const manipResult = await ImageManipulator.manipulateAsync(
        currentUri,
        actions,
        { compress: JPEG_QUALITY, format: ImageManipulator.SaveFormat.JPEG }
    );

    return {
        uri: manipResult.uri,
        width: manipResult.width,
        height: manipResult.height,
    };
}

async function prepareImage(uri: string, mimeType: string, fileSize?: number): Promise<LocalImage> {
    if (Platform.OS !== 'web') {
        return { uri, width: 512, height: 512, mimeType };
    }

    const image = new Image();
    image.src = uri;
    await new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = reject;
    });

    const width = image.naturalWidth;
    const height = image.naturalHeight;
    if (shouldPassthrough(mimeType, width, height, fileSize)) {
        return { uri, width, height, mimeType };
    }

    const compressed = await compressImage(uri, width, height);
    return {
        uri: compressed.uri,
        width: compressed.width,
        height: compressed.height,
        mimeType: 'image/jpeg',
    };
}

export function useImagePicker(options: UseImagePickerOptions = {}): UseImagePickerReturn {
    const {
        maxImages = DEFAULT_MAX_IMAGES,
        allowedTypes = DEFAULT_ALLOWED_TYPES,
    } = options;

    const [images, setImages] = React.useState<LocalImage[]>([]);
    const imagesRef = React.useRef<LocalImage[]>(images);
    const pendingJobsRef = React.useRef<Map<string, Promise<void>>>(new Map());
    const generationRef = React.useRef(0);
    const compressionQueueRef = React.useRef<Array<() => Promise<void>>>([]);
    const activeCompressionsRef = React.useRef(0);

    const ownedBlobUrlsRef = React.useRef<Set<string>>(new Set());
    const inFlightBlobUrlsRef = React.useRef<Set<string>>(new Set());

    const revokeBlobUrlIfUnused = React.useCallback((uri: string) => {
        if (Platform.OS !== 'web') return;
        if (!ownedBlobUrlsRef.current.has(uri)) return;
        if (inFlightBlobUrlsRef.current.has(uri)) return;
        if (imagesRef.current.some((item) => item.uri === uri)) return;
        ownedBlobUrlsRef.current.delete(uri);
        try {
            URL.revokeObjectURL(uri);
        } catch {
            // Ignore already-revoked object URLs.
        }
    }, []);

    React.useEffect(() => () => {
        if (Platform.OS !== 'web') return;
        for (const uri of ownedBlobUrlsRef.current) {
            if (!inFlightBlobUrlsRef.current.has(uri)) {
                try {
                    URL.revokeObjectURL(uri);
                } catch {
                    // Ignore already-revoked object URLs.
                }
            }
        }
        ownedBlobUrlsRef.current.clear();
    }, []);

    const updateImages = React.useCallback((updater: (previous: LocalImage[]) => LocalImage[]) => {
        const previous = imagesRef.current;
        const next = updater(previous);
        imagesRef.current = next;
        setImages(next);
        if (Platform.OS === 'web' && ownedBlobUrlsRef.current.size > 0) {
            for (const item of previous) {
                if (item.uri && ownedBlobUrlsRef.current.has(item.uri)) {
                    revokeBlobUrlIfUnused(item.uri);
                }
            }
        }
    }, [revokeBlobUrlIfUnused]);

    const pumpCompressionQueue = React.useCallback(() => {
        while (activeCompressionsRef.current < COMPRESS_CONCURRENCY && compressionQueueRef.current.length > 0) {
            const task = compressionQueueRef.current.shift()!;
            activeCompressionsRef.current += 1;
            void task().finally(() => {
                activeCompressionsRef.current -= 1;
                pumpCompressionQueue();
            });
        }
    }, []);

    const scheduleCompressionForSlot = React.useCallback((
        id: string,
        asset: ImagePicker.ImagePickerAsset,
        mimeType: string,
        batchGeneration: number,
        onFinish: () => void,
    ) => {
        compressionQueueRef.current.push(async () => {
            try {
                const stillPresent = generationRef.current === batchGeneration
                    && imagesRef.current.some((item) => item.id === id);
                if (!stillPresent) {
                    return;
                }

                try {
                    const compressed = await compressImage(asset.uri, asset.width, asset.height);
                    if (generationRef.current !== batchGeneration) return;
                    updateImages((previous) => previous.map((item) => item.id === id
                        ? {
                            id,
                            uri: compressed.uri,
                            width: compressed.width,
                            height: compressed.height,
                            mimeType: 'image/jpeg',
                        }
                        : item));
                } catch (error) {
                    if (generationRef.current !== batchGeneration) return;
                    if (isServerSupportedImageType(mimeType)) {
                        console.warn('[ImagePicker] Failed to compress image, using original:', error);
                        updateImages((previous) => previous.map((item) => item.id === id
                            ? {
                                id,
                                uri: asset.uri,
                                width: asset.width,
                                height: asset.height,
                                mimeType,
                            }
                            : item));
                    } else {
                        console.warn(`[ImagePicker] Failed to transcode unsupported image (${mimeType}), skipping:`, error);
                        updateImages((previous) => previous.filter((item) => item.id !== id));
                    }
                }
            } finally {
                onFinish();
            }
        });
        pumpCompressionQueue();
    }, [pumpCompressionQueue, updateImages]);

    const canAddMore = images.length < maxImages;

    const addImages = React.useCallback(async (newImages: ImagePicker.ImagePickerAsset[]) => {
        const remaining = Math.max(0, maxImages - imagesRef.current.length);
        const toAdd = newImages.filter(isPickerImageAsset).slice(0, remaining);
        if (toAdd.length === 0) return;

        const batchGeneration = generationRef.current;
        const staged: LocalImage[] = [];
        const jobs: Array<{
            id: string;
            asset: ImagePicker.ImagePickerAsset;
            mimeType: string;
            resolve: () => void;
        }> = [];

        for (const img of toAdd) {
            const id = createLocalImageId();
            const mimeType = normalizeImageMimeType(img.mimeType);

            if (allowedTypes.includes(mimeType) && shouldPassthrough(mimeType, img.width, img.height, img.fileSize)) {
                staged.push({
                    id,
                    uri: img.uri,
                    width: img.width,
                    height: img.height,
                    mimeType,
                });
                continue;
            }

            // Show the picked image immediately in the composer while resizing/transcoding in the background.
            staged.push({
                id,
                uri: img.uri,
                width: img.width,
                height: img.height,
                mimeType,
                processing: true,
            });

            let resolveJob!: () => void;
            const promise = new Promise<void>((resolve) => {
                resolveJob = resolve;
            });
            pendingJobsRef.current.set(id, promise);
            jobs.push({ id, asset: img, mimeType, resolve: resolveJob });
        }

        updateImages((previous) => appendWithinLimit(previous, staged, maxImages));

        for (const job of jobs) {
            scheduleCompressionForSlot(job.id, job.asset, job.mimeType, batchGeneration, () => {
                pendingJobsRef.current.delete(job.id);
                job.resolve();
            });
        }
    }, [maxImages, allowedTypes, updateImages, scheduleCompressionForSlot]);

    const pickFromGallery = React.useCallback(async ({ onVideos }: { onVideos?: (videos: ImagePicker.ImagePickerAsset[]) => void } = {}) => {
        // Videos have their own limit, so a full set of images only stops an images-only pick
        if (!canAddMore && !onVideos) {
            Modal.alert('Limit Reached', `Maximum ${maxImages} images allowed`);
            return;
        }

        try {
            const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
            if (!permission.granted) {
                Modal.alert('Permission Required', 'Please allow access to your photo library in settings');
                return;
            }

            const batchGeneration = generationRef.current;
            let didReceiveStreaming = false;
            const slotBySelectionIndex = new Map<number, { id: string; resolve: () => void; fulfilled: boolean }>();

            const finishSlot = (slot: { id: string; resolve: () => void; fulfilled: boolean }) => {
                pendingJobsRef.current.delete(slot.id);
                slot.resolve();
            };

            const fulfillSlotWithAsset = (
                slot: { id: string; resolve: () => void; fulfilled: boolean },
                asset: ImagePicker.ImagePickerAsset,
            ) => {
                if (slot.fulfilled) return;
                slot.fulfilled = true;

                if (generationRef.current !== batchGeneration || !imagesRef.current.some((item) => item.id === slot.id)) {
                    finishSlot(slot);
                    return;
                }

                if (!isPickerImageAsset(asset)) {
                    updateImages((previous) => previous.filter((item) => item.id !== slot.id));
                    finishSlot(slot);
                    return;
                }

                const mimeType = normalizeImageMimeType(asset.mimeType);
                if (allowedTypes.includes(mimeType) && shouldPassthrough(mimeType, asset.width, asset.height, asset.fileSize)) {
                    updateImages((previous) => previous.map((item) => item.id === slot.id
                        ? {
                            id: slot.id,
                            uri: asset.uri,
                            width: asset.width,
                            height: asset.height,
                            mimeType,
                        }
                        : item));
                    finishSlot(slot);
                    return;
                }

                // Light up the placeholder immediately with the exported thumbnail while background compression runs.
                updateImages((previous) => previous.map((item) => item.id === slot.id
                    ? {
                        id: slot.id,
                        uri: asset.uri,
                        width: asset.width,
                        height: asset.height,
                        mimeType,
                        processing: true,
                    }
                    : item));
                scheduleCompressionForSlot(slot.id, asset, mimeType, batchGeneration, () => finishSlot(slot));
            };

            const subscriptions: Array<{ remove: () => void }> = [];
            if (nativeImagePicker?.addListener) {
                subscriptions.push(
                    nativeImagePicker.addListener('onPickStarted', (event: PickStartedEvent) => {
                        if (!event || typeof event.count !== 'number' || event.count <= 0) return;
                        didReceiveStreaming = true;

                        const types = Array.isArray(event.types) && event.types.length === event.count
                            ? event.types
                            : Array.from({ length: event.count }, () => 'image');
                        const remaining = Math.max(0, maxImages - imagesRef.current.length);
                        const placeholders: LocalImage[] = [];

                        for (let index = 0; index < types.length && placeholders.length < remaining; index++) {
                            if (types[index] === 'video') continue;
                            const id = createLocalImageId();
                            let resolveSlot!: () => void;
                            const promise = new Promise<void>((resolve) => {
                                resolveSlot = resolve;
                            });
                            pendingJobsRef.current.set(id, promise);
                            slotBySelectionIndex.set(index, { id, resolve: resolveSlot, fulfilled: false });
                            placeholders.push({
                                id,
                                uri: '',
                                width: 0,
                                height: 0,
                                mimeType: 'image/jpeg',
                                processing: true,
                            });
                        }

                        if (placeholders.length > 0) {
                            updateImages((previous) => appendWithinLimit(previous, placeholders, maxImages));
                        }
                    }),
                    nativeImagePicker.addListener('onAssetReady', (event: AssetReadyEvent) => {
                        if (!event || typeof event.index !== 'number' || !event.asset) return;
                        const slot = slotBySelectionIndex.get(event.index);
                        if (!slot) return;
                        fulfillSlotWithAsset(slot, event.asset);
                    }),
                );
            }

            try {
                const result = await ImagePicker.launchImageLibraryAsync({
                    mediaTypes: onVideos ? ['images', 'videos'] : ['images'],
                    allowsMultipleSelection: true,
                    orderedSelection: true,
                    selectionLimit: onVideos ? 0 : maxImages - imagesRef.current.length,
                    // Use iOS fast-path copy (quality: 1 + Current) so the picker dismisses immediately;
                    // our background worker compresses/transcodes (including HEIC -> JPEG) without blocking preview.
                    preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Current,
                    quality: 1,
                });

                if (!result.canceled && result.assets.length > 0) {
                    const videos = result.assets.filter((asset) => asset.type === 'video');
                    const picked = result.assets.filter((asset) => asset.type !== 'video');
                    if (videos.length > 0) onVideos?.(videos);

                    if (didReceiveStreaming) {
                        if (picked.length > slotBySelectionIndex.size) {
                            Modal.alert('Limit Reached', `Maximum ${maxImages} images allowed`);
                        }
                        // Backfill any slot whose streaming event was missed before the promise resolved.
                        result.assets.forEach((asset, index) => {
                            const slot = slotBySelectionIndex.get(index);
                            if (slot && !slot.fulfilled) {
                                fulfillSlotWithAsset(slot, asset);
                            }
                        });
                    } else {
                        if (picked.length > maxImages - imagesRef.current.length) {
                            Modal.alert('Limit Reached', `Maximum ${maxImages} images allowed`);
                        }
                        if (picked.length > 0) await addImages(picked);
                    }
                }
            } finally {
                for (const sub of subscriptions) {
                    sub.remove();
                }
                // Clean up any unfulfilled placeholder slots (e.g. export error or cancellation).
                const unfulfilledIds = new Set<string>();
                for (const slot of slotBySelectionIndex.values()) {
                    if (!slot.fulfilled) {
                        unfulfilledIds.add(slot.id);
                        finishSlot(slot);
                    }
                }
                if (unfulfilledIds.size > 0) {
                    updateImages((previous) => previous.filter((item) => !item.id || !unfulfilledIds.has(item.id)));
                }
            }
        } catch (error) {
            console.error('[ImagePicker] Gallery pick failed:', error);
            Modal.alert('Error', 'Failed to select image. Please try again.');
        }
    }, [canAddMore, maxImages, allowedTypes, addImages, updateImages, scheduleCompressionForSlot]);

    const pickFromCamera = React.useCallback(async () => {
        if (!canAddMore) {
            Modal.alert('Limit Reached', `Maximum ${maxImages} images allowed`);
            return;
        }

        try {
            const permission = await ImagePicker.requestCameraPermissionsAsync();
            if (!permission.granted) {
                Modal.alert('Permission Required', 'Please allow access to your camera in settings');
                return;
            }

            const result = await ImagePicker.launchCameraAsync({
                mediaTypes: ['images'],
                quality: 1,
            });

            if (!result.canceled && result.assets.length > 0) {
                await addImages(result.assets);
            }
        } catch (error) {
            console.error('[ImagePicker] Camera pick failed:', error);
            Modal.alert('Error', 'Failed to capture image. Please try again.');
        }
    }, [canAddMore, maxImages, addImages]);

    const addImageFromUri = React.useCallback(async (uri: string, mimeType: string) => {
        if (!canAddMore) {
            Modal.alert('Limit Reached', `Maximum ${maxImages} images allowed`);
            return;
        }

        if (!allowedTypes.includes(mimeType)) {
            Modal.alert('Invalid Type', 'Only JPEG and PNG images are supported');
            return;
        }

        const image = await prepareImage(uri, mimeType);
        updateImages((previous) => appendWithinLimit(previous, [{ ...image, id: createLocalImageId() }], maxImages));
    }, [canAddMore, maxImages, allowedTypes, updateImages]);

    const addImagesFromFiles = React.useCallback(async (files: File[]) => {
        if (Platform.OS !== 'web') return;

        const remaining = maxImages - imagesRef.current.length;
        if (remaining <= 0) {
            Modal.alert('Limit Reached', `Maximum ${maxImages} images allowed`);
            return;
        }

        const selectedFiles = files
            .filter((file) => allowedTypes.includes(file.type))
            .slice(0, remaining);
        if (selectedFiles.length === 0) return;

        const batchGeneration = generationRef.current;
        const staged: LocalImage[] = [];
        const jobs: Array<{
            id: string;
            uri: string;
            file: File;
            resolve: () => void;
        }> = [];

        for (const file of selectedFiles) {
            const id = createLocalImageId();
            const uri = URL.createObjectURL(file);
            ownedBlobUrlsRef.current.add(uri);
            inFlightBlobUrlsRef.current.add(uri);
            staged.push({
                id,
                uri,
                width: 0,
                height: 0,
                mimeType: normalizeImageMimeType(file.type),
                processing: true,
            });
            let resolveJob!: () => void;
            const promise = new Promise<void>((resolve) => {
                resolveJob = resolve;
            });
            pendingJobsRef.current.set(id, promise);
            jobs.push({ id, uri, file, resolve: resolveJob });
        }

        updateImages((previous) => appendWithinLimit(previous, staged, maxImages));

        let cursor = 0;
        const workerCount = Math.min(COMPRESS_CONCURRENCY, jobs.length);
        const runWorker = async () => {
            while (true) {
                const job = jobs[cursor++];
                if (!job) return;
                const { id, uri, file, resolve } = job;
                try {
                    const stillPresent = generationRef.current === batchGeneration
                        && imagesRef.current.some((item) => item.id === id);
                    if (!stillPresent) continue;
                    try {
                        const prepared = await prepareImage(uri, file.type, file.size);
                        if (generationRef.current !== batchGeneration) continue;
                        updateImages((previous) => previous.map((item) => item.id === id
                            ? { id, ...prepared }
                            : item));
                    } catch (error) {
                        if (generationRef.current !== batchGeneration) continue;
                        console.warn('[ImagePicker] Failed to prepare web image, skipping:', error);
                        updateImages((previous) => previous.filter((item) => item.id !== id));
                    }
                } finally {
                    inFlightBlobUrlsRef.current.delete(uri);
                    revokeBlobUrlIfUnused(uri);
                    pendingJobsRef.current.delete(id);
                    resolve();
                }
            }
        };

        for (let i = 0; i < workerCount; i++) {
            void runWorker();
        }
    }, [allowedTypes, maxImages, revokeBlobUrlIfUnused, updateImages]);

    const addSharedImages = React.useCallback(async (files: SharedFile[]) => {
        const room = Math.max(0, maxImages - imagesRef.current.length);
        const rest = files.slice(room);
        const processed: LocalImage[] = [];
        for (const file of files.slice(0, room)) {
            try {
                let { width, height } = file;
                if (!width || !height) {
                    ({ width, height } = await NativeImage.getSize(file.uri));
                }
                if (allowedTypes.includes(file.mimeType) && shouldPassthrough(file.mimeType, width, height, file.size ?? undefined)) {
                    processed.push({ id: createLocalImageId(), uri: file.uri, width, height, mimeType: file.mimeType });
                    continue;
                }
                // Too large, or a type the agents don't read (HEIC from the photo library): a JPEG
                const compressed = await compressImage(file.uri, width, height);
                processed.push({ id: createLocalImageId(), ...compressed, mimeType: 'image/jpeg' });
                discardSharedFiles([file]);
            } catch (error) {
                console.warn('[ImagePicker] Shared image could not be read, attaching it as a file:', error);
                rest.push(file);
            }
        }
        updateImages((previous) => appendWithinLimit(previous, processed, maxImages));
        return rest;
    }, [maxImages, allowedTypes, updateImages]);

    const removeImage = React.useCallback((index: number) => {
        updateImages((prev) => prev.filter((_, i) => i !== index));
    }, [updateImages]);

    const clearImages = React.useCallback(() => {
        generationRef.current += 1;
        updateImages(() => []);
    }, [updateImages]);

    const initImages = React.useCallback((newImages: LocalImage[]) => {
        generationRef.current += 1;
        updateImages(() => newImages.slice(0, maxImages).map((img) => ({
            id: img.id ?? createLocalImageId(),
            uri: img.uri,
            width: img.width,
            height: img.height,
            mimeType: img.mimeType,
        })));
    }, [maxImages, updateImages]);

    const waitForImages = React.useCallback(async (): Promise<LocalImage[]> => {
        while (pendingJobsRef.current.size > 0) {
            await Promise.all([...pendingJobsRef.current.values()]);
        }
        return imagesRef.current.filter((img) => Boolean(img.uri) && !img.processing);
    }, []);

    return {
        images,
        pickFromGallery,
        pickFromCamera,
        addImageFromUri,
        addImagesFromFiles,
        addSharedImages,
        removeImage,
        clearImages,
        initImages,
        waitForImages,
        canAddMore,
    };
}
