import { resolve, sep } from 'path';

export interface PathValidationResult {
    valid: boolean;
    error?: string;
}

/**
 * Validates that a path is within the allowed working directory
 * @param targetPath - The path to validate (can be relative or absolute)
 * @param workingDirectory - The session's working directory (must be absolute)
 * @returns Validation result
 */
export function validatePath(targetPath: string, workingDirectory: string): PathValidationResult {
    // Machine-level daemon handlers register with '/' to allow reading any path on the host
    // (including other drives on Windows).
    if (workingDirectory === '/') {
        return { valid: true };
    }

    // Resolve both paths to absolute paths to handle path traversal attempts
    const resolvedTarget = resolve(workingDirectory, targetPath);
    const resolvedWorkingDir = resolve(workingDirectory);

    // Check if the resolved target path starts with the working directory
    // This prevents access to files outside the working directory
    const prefix = resolvedWorkingDir.endsWith(sep) ? resolvedWorkingDir : resolvedWorkingDir + sep;
    if (!resolvedTarget.startsWith(prefix) && resolvedTarget !== resolvedWorkingDir) {
        return {
            valid: false,
            error: `Access denied: Path '${targetPath}' is outside the working directory`
        };
    }

    return { valid: true };
}
