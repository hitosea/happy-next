export interface LocalImage {
    /** Stable client-side ID so replacing the URI after background compression does not flicker. */
    id?: string;
    uri: string;
    width: number;
    height: number;
    mimeType: string;
    /** True while the image is being resized/transcoded in the background after selection. */
    processing?: boolean;
}

export interface ImagePreviewProps {
    images: LocalImage[];
    onRemove: (index: number) => void;
    maxImages?: number;
    disabled?: boolean;
}
