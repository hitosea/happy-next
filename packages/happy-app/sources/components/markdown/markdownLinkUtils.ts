/**
 * Pure utility functions for resolving markdown links to in-app file viewer routes.
 */

export function encodeFilePathForRoute(filePath: string): string {
    const bytes = new TextEncoder().encode(filePath);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
}

export function parsePositiveInt(value?: string): number | undefined {
    if (!value) return undefined;
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const FILE_URL_PREFIX = /^file:\/\//i;
const APP_INTERNAL_ROUTE_PREFIX = /^\/session(?:\/|$)/;

function normalizeSlashes(path: string): string {
    return path.replace(/\\/g, '/');
}

export function parseLineAndColumn(source?: string): { line?: number; column?: number } {
    if (!source) return {};
    const trimmed = source.trim();
    const lMatch = /^L(\d+)(?:(?:C|:)(\d+))?(?:-L?\d+(?:(?:C|:)\d+)?)?$/i.exec(trimmed);
    if (lMatch) {
        return {
            line: parsePositiveInt(lMatch[1]),
            column: parsePositiveInt(lMatch[2]),
        };
    }
    const simpleMatch = /^(\d+)(?::(\d+))?(?:-\d+(?::\d+)?)?$/.exec(trimmed);
    if (simpleMatch) {
        return {
            line: parsePositiveInt(simpleMatch[1]),
            column: parsePositiveInt(simpleMatch[2]),
        };
    }
    return {};
}

export function parseLocalFileReference(rawUrl: string): { filePath: string; line?: number; column?: number } {
    let url = rawUrl.trim();
    const isFileUrl = FILE_URL_PREFIX.test(url);

    if (isFileUrl) {
        url = url.slice('file://'.length);
        if (/^localhost(?=\/)/i.test(url)) {
            url = url.slice('localhost'.length);
        }
    }

    let hash = '';
    const hashIndex = url.indexOf('#');
    if (hashIndex >= 0) {
        hash = url.slice(hashIndex + 1);
        url = url.slice(0, hashIndex);
    }

    let filePath = url;
    let line: number | undefined;
    let column: number | undefined;

    const fromHash = parseLineAndColumn(hash);
    line = fromHash.line;
    column = fromHash.column;

    if (!line) {
        const withLineMatch = /^(.*):(\d+)(?::(\d+))?$/.exec(filePath);
        if (withLineMatch && !filePath.includes('://')) {
            filePath = withLineMatch[1];
            line = parsePositiveInt(withLineMatch[2]);
            column = parsePositiveInt(withLineMatch[3]);
        }
    }

    try {
        filePath = decodeURIComponent(filePath);
    } catch {
        // Keep raw path when decode fails.
    }

    // Windows file URLs carry a leading slash before the drive letter (e.g. file:///C:/...)
    if (isFileUrl && /^\/[A-Za-z]:[\\/]/.test(filePath)) {
        filePath = filePath.slice(1);
    }

    return { filePath, line, column };
}

export function isLikelyRelativeFilePath(path: string): boolean {
    if (!path || path.startsWith('/') || path.startsWith('#')) return false;
    if (path.includes('://')) return false;
    if (path.startsWith('./') || path.startsWith('../')) return true;
    return path.includes('/');
}

export function normalizeDirectoryPath(path?: string | null): string | null {
    if (!path) return null;
    const trimmed = path.trim();
    if (WINDOWS_DRIVE_PATH.test(trimmed)) {
        const normalized = normalizeSlashes(trimmed);
        const drive = normalized.slice(0, 2).toUpperCase();
        const rest = normalized.slice(2).replace(/\/+$/, '');
        return rest ? `${drive}${rest}` : `${drive}/`;
    }
    if (!trimmed.startsWith('/')) return null;
    if (trimmed === '/') return '/';
    return trimmed.replace(/\/+$/, '');
}

export function isPathInsideDirectory(path: string, directory?: string | null): boolean {
    const normalizedDir = normalizeDirectoryPath(directory);
    if (!normalizedDir) return false;
    if (WINDOWS_DRIVE_PATH.test(normalizedDir)) {
        if (!WINDOWS_DRIVE_PATH.test(path)) return false;
        const normalizedPath = normalizeSlashes(path);
        const target = `${normalizedPath.slice(0, 2).toUpperCase()}${normalizedPath.slice(2)}`;
        if (normalizedDir.endsWith('/')) return target.startsWith(normalizedDir);
        return target === normalizedDir || target.startsWith(`${normalizedDir}/`);
    }
    if (normalizedDir === '/') return path.startsWith('/');
    return path === normalizedDir || path.startsWith(`${normalizedDir}/`);
}

export function isLikelyAbsoluteFilePath(path: string, context: {
    sessionWorkingDirectory?: string | null;
    sessionHomeDirectory?: string | null;
    isFileUrl?: boolean;
} = {}): boolean {
    const isPosixAbsolute = path.startsWith('/') && !path.startsWith('//');
    const isWindowsAbsolute = WINDOWS_DRIVE_PATH.test(path);
    if (!isPosixAbsolute && !isWindowsAbsolute) return false;
    if (isWindowsAbsolute) {
        return normalizeSlashes(path).slice(3).replace(/^\/+/, '').length > 0;
    }
    if (path === '/') return false;
    if (context.isFileUrl) return true;
    if (isPathInsideDirectory(path, context.sessionWorkingDirectory)) return true;
    if (isPathInsideDirectory(path, context.sessionHomeDirectory)) return true;
    if (APP_INTERNAL_ROUTE_PREFIX.test(path)) return false;
    const segments = path.split('/').filter(Boolean);
    if (segments.length >= 2) return true;
    return segments.length === 1 && segments[0].includes('.');
}

function expandHomeRelativePath(path: string, homeDirectory: string): string {
    const normalizedHome = normalizeDirectoryPath(homeDirectory);
    const rest = path.slice(2).replace(/^\/+/, '');
    if (!normalizedHome) return path;
    if (normalizedHome.endsWith('/')) return `${normalizedHome}${rest}`;
    return `${normalizedHome}/${rest}`;
}

export function joinPosixPath(basePath: string, relativePath: string): string {
    const baseParts = basePath.split('/').filter(Boolean);
    const relativeParts = relativePath.split('/');
    const combined = [...baseParts];

    for (const part of relativeParts) {
        if (!part || part === '.') continue;
        if (part === '..') {
            if (combined.length > 0) {
                combined.pop();
            }
            continue;
        }
        combined.push(part);
    }

    return `/${combined.join('/')}`;
}

export function buildSessionFileHref(args: {
    sessionId: string;
    filePath: string;
    line?: number;
    column?: number;
}): string {
    const encodedPath = encodeURIComponent(encodeFilePathForRoute(args.filePath));
    const queryParams = [`path=${encodedPath}`, 'view=file'];
    if (args.line) queryParams.push(`line=${args.line}`);
    if (args.column) queryParams.push(`column=${args.column}`);
    return `/session/${args.sessionId}/file?${queryParams.join('&')}`;
}

export function resolveMarkdownLink(args: {
    rawUrl: string;
    sessionId?: string;
    sessionWorkingDirectory?: string | null;
    sessionHomeDirectory?: string | null;
}): { href: string; target?: '_blank' } {
    const trimmed = args.rawUrl.trim();
    if (!trimmed) {
        return { href: args.rawUrl };
    }

    const isHttpLike = /^(https?:|mailto:|tel:)/i.test(trimmed);
    if (isHttpLike) {
        return { href: trimmed, target: '_blank' };
    }

    const isFileUrl = FILE_URL_PREFIX.test(trimmed);
    if (isFileUrl || trimmed.startsWith('/') || WINDOWS_DRIVE_PATH.test(trimmed)) {
        if (args.sessionId) {
            const parsed = parseLocalFileReference(trimmed);
            if (isLikelyAbsoluteFilePath(parsed.filePath, {
                sessionWorkingDirectory: args.sessionWorkingDirectory,
                sessionHomeDirectory: args.sessionHomeDirectory,
                isFileUrl,
            })) {
                return {
                    href: buildSessionFileHref({
                        sessionId: args.sessionId,
                        filePath: parsed.filePath,
                        line: parsed.line,
                        column: parsed.column,
                    }),
                };
            }
        }
        return { href: trimmed };
    }

    if (trimmed.startsWith('~/') && args.sessionId && args.sessionHomeDirectory) {
        const parsed = parseLocalFileReference(trimmed);
        const expanded = expandHomeRelativePath(parsed.filePath, args.sessionHomeDirectory);
        if (isLikelyAbsoluteFilePath(expanded, {
            sessionWorkingDirectory: args.sessionWorkingDirectory,
            sessionHomeDirectory: args.sessionHomeDirectory,
        })) {
            return {
                href: buildSessionFileHref({
                    sessionId: args.sessionId,
                    filePath: expanded,
                    line: parsed.line,
                    column: parsed.column,
                }),
            };
        }
    }

    if (args.sessionId && args.sessionWorkingDirectory && isLikelyRelativeFilePath(trimmed)) {
        const parsed = parseLocalFileReference(trimmed);
        const absolutePath = joinPosixPath(args.sessionWorkingDirectory, parsed.filePath);
        return {
            href: buildSessionFileHref({
                sessionId: args.sessionId,
                filePath: absolutePath,
                line: parsed.line,
                column: parsed.column,
            }),
        };
    }

    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
        return { href: trimmed, target: '_blank' };
    }

    return { href: trimmed };
}
