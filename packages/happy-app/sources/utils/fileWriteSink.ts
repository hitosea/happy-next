import { Directory, File } from 'expo-file-system';

export type FileWriteSink = {
    readonly uri: string;
    write: (data: Uint8Array<ArrayBuffer>) => void;
    close: () => void;
    remove: () => void;
};

/**
 * Writes a downloaded file chunk by chunk into an open handle. The caller owns the directory and
 * decides whether the file stays (close) or is discarded (remove).
 */
export function openFileWriteSink(
    directory: Directory,
    name: string,
    options: { createDirectory?: boolean; overwrite?: boolean } = {},
): FileWriteSink {
    if (options.createDirectory && !directory.exists) directory.create({ intermediates: true });
    const file = new File(directory, name);
    file.create({ overwrite: options.overwrite ?? false });
    let handle: ReturnType<File['open']>;
    try {
        handle = file.open();
    } catch (error) {
        try {
            if (file.exists) file.delete();
        } catch {
            /* Leaving a partial file behind is safer than masking the open error. */
        }
        throw error;
    }
    let closed = false;
    const closeHandle = () => {
        if (closed) return;
        closed = true;
        try {
            handle.close();
        } catch {
            /* Closing an already-failed handle is safe. */
        }
    };
    return {
        uri: file.uri,
        write(data) {
            if (closed) throw new Error('File sink closed');
            handle.writeBytes(data);
        },
        close() {
            closeHandle();
        },
        remove() {
            closeHandle();
            try {
                if (file.exists) file.delete();
            } catch {
                /* Partial file is safe to remove later. */
            }
        },
    };
}
