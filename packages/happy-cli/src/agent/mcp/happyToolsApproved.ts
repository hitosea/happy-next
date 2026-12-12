/**
 * Happy's own minimal UI-focused MCP tools that every agent runs without asking,
 * in every permission mode.
 *
 * - change_title / preview_html: the app's title and a document for the app to render. The
 *   app issues them and renders change_title as an event, not a tool row, so a pending
 *   permission for it has no footer to approve it from and the turn would hang.
 * - send_file: shows the user a file the agent can already read; it changes nothing.
 *
 * Platform capabilities (orchestrator, scheduled tasks, cross-session) are provided by the
 * `happy` CLI with read-only subcommand auto-approval in `happyCliPermissions.ts`.
 *
 * Unprefixed names; Claude and Qoder see them as `mcp__happy__<name>`.
 */
export const HAPPY_TOOLS_APPROVED_WITHOUT_ASKING: readonly string[] = [
    'change_title',
    'preview_html',
    'send_file',
];

export const HAPPY_TOOLS_APPROVED_WITHOUT_ASKING_PREFIXED: readonly string[] =
    HAPPY_TOOLS_APPROVED_WITHOUT_ASKING.map(name => `mcp__happy__${name}`);
