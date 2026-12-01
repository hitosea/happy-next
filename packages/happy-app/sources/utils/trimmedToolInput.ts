/**
 * Whether a tool call's input is the CLI's trimmed edit metadata (`{ file_path, _trimmed, callId, additions, deletions }`),
 * whose diff is fetched on demand through the getDiffDetail RPC rather than carried in the message.
 */
export function isTrimmedToolInput(input: unknown): boolean {
    return !!input && typeof input === 'object' && (input as { _trimmed?: unknown })._trimmed === true;
}
