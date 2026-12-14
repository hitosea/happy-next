/**
 * Parsers for special commands that require dedicated remote session handling
 */

export interface CompactCommandResult {
    isCompact: boolean;
    originalMessage: string;
}

export interface ClearCommandResult {
    isClear: boolean;
}

export interface SpecialCommandResult {
    type: 'compact' | 'clear' | null;
    originalMessage?: string;
}

/**
 * Parse /compact command
 * Matches messages starting with "/compact" followed by whitespace or exactly "/compact"
 */
export function parseCompact(message: string): CompactCommandResult {
    const trimmed = message.trim();

    if (trimmed === '/compact' || /^\/compact\s/.test(trimmed)) {
        return {
            isCompact: true,
            originalMessage: trimmed
        };
    }

    return {
        isCompact: false,
        originalMessage: message
    };
}

/**
 * Parse /clear command (and its habitual alias /new)
 * Matches exactly "/clear" or "/new"
 */
export function parseClear(message: string): ClearCommandResult {
    const trimmed = message.trim();

    return {
        isClear: trimmed === '/clear' || trimmed === '/new'
    };
}

/**
 * Unified parser for special commands
 * Returns the type of command and original message if applicable
 */
export function parseSpecialCommand(message: string): SpecialCommandResult {
    const compactResult = parseCompact(message);
    if (compactResult.isCompact) {
        return {
            type: 'compact',
            originalMessage: compactResult.originalMessage
        };
    }
    
    const clearResult = parseClear(message);
    if (clearResult.isClear) {
        return {
            type: 'clear'
        };
    }
    
    return {
        type: null
    };
}