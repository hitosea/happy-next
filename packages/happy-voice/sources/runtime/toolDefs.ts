/**
 * The 15 voice tools, in OpenAI/Ark `tools` format. The happy-server tool
 * bridge routes by name (voice-tool:<name>), so tool names and parameter
 * schemas must stay stable; descriptions are free to refine for the model.
 */

export interface OpenAiTool {
    type: 'function';
    function: {
        name: string;
        description: string;
        parameters: Record<string, unknown>;
    };
}

const emptyParams = {
    type: 'object' as const,
    properties: {},
    required: [] as string[],
    additionalProperties: false,
};

export const TOOL_DEFINITIONS: OpenAiTool[] = [
    {
        type: 'function',
        function: {
            name: 'messageHappyCode',
            description:
                'Forward a message to the coding agent (Happy). Use for code/project tasks, or when the user explicitly asks to send something. For app operations — sessions, settings, navigation — use the dedicated tools instead.',
            parameters: {
                type: 'object',
                properties: {
                    message: { type: 'string', description: 'Message to forward to Happy' },
                },
                required: ['message'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'processPermissionRequest',
            description: 'Allow or deny the pending permission request.',
            parameters: {
                type: 'object',
                properties: {
                    decision: { type: 'string', enum: ['allow', 'deny'] },
                },
                required: ['decision'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'listSessions',
            description: 'List all coding sessions. Returns the full ordered list (with ids and names) as text and opens a session picker for the user. Use a returned id for a follow-up switchSession or deleteSessionTool call.',
            parameters: {
                type: 'object',
                properties: {
                    includeOffline: {
                        type: 'boolean',
                        description: 'Include offline sessions. Defaults to false.',
                    },
                },
                required: [],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'switchSession',
            description: 'Switch to a different coding session. Omit sessionId to let the user pick from a list; pass sessionId (from listSessions, or a session name) to switch directly.',
            parameters: {
                type: 'object',
                properties: {
                    sessionId: { type: 'string', description: 'Optional. Target session ID from listSessions, or session name. Omit to open the picker.' },
                },
                required: [],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'createSession',
            description: 'Create a new coding session. Directory and machine are chosen automatically from the active session, or the user\'s most recent path.',
            parameters: emptyParams,
        },
    },
    {
        type: 'function',
        function: {
            name: 'changeSessionSettings',
            description: 'Change the active session\'s permission mode.',
            parameters: {
                type: 'object',
                properties: {
                    mode: {
                        type: 'string',
                        description: 'Permission mode for the active session agent. Claude: default, acceptEdits, plan, auto, bypassPermissions. Codex: default, read-only, on-failure, full-auto. Gemini: default, auto_edit, plan, yolo. Qoder: default, acceptEdits, auto, dontAsk, yolo. On an invalid value the tool returns valid modes.',
                    },
                },
                required: ['mode'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'getSessionStatus',
            description: 'Get current status from the active coding session.',
            parameters: emptyParams,
        },
    },
    {
        type: 'function',
        function: {
            name: 'getLatestAssistantReply',
            description:
                'Use when the user asks what Happy just replied. Returns the latest assistant text from the active coding session.',
            parameters: {
                type: 'object',
                properties: {
                    maxChars: {
                        type: 'integer',
                        minimum: 1,
                        maximum: 2000,
                        description: 'Max characters to return',
                    },
                },
                required: [],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'deleteSessionTool',
            description: 'Archive (delete) a coding session. Omit sessionId to let the user pick from a list; pass sessionId (from listSessions, or a session name) to archive it after a short confirmation.',
            parameters: {
                type: 'object',
                properties: {
                    sessionId: { type: 'string', description: 'Optional. Target session ID from listSessions or session name. Omit to open the picker.' },
                },
                required: [],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'navigateHome',
            description: 'Navigate to the home screen and leave the current conversation.',
            parameters: emptyParams,
        },
    },
    {
        type: 'function',
        function: {
            name: 'endVoiceConversation',
            description: 'End the current voice conversation.',
            parameters: emptyParams,
        },
    },
    {
        type: 'function',
        function: {
            name: 'cancelPendingAction',
            description: 'Cancel the pending voice confirmation or session picker. Use when the user says "cancel" / "stop" / "算了" while one is open.',
            parameters: emptyParams,
        },
    },
    {
        type: 'function',
        function: {
            name: 'listBots',
            description:
                'List all account-level AI Bots, their host machine, managed/observed session counts, and any pending decisions waiting for the user (needs_you). Use when the user asks about their bots or what bots need approval.',
            parameters: {
                type: 'object',
                properties: {
                    refresh: {
                        type: 'boolean',
                        description: 'Force refresh from server before listing. Defaults to true.',
                    },
                },
                required: [],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'handoffSessionToBot',
            description:
                'Hand off a coding session to an account-level Bot (manage or observe), or pause/resume/detach an existing Bot lease on a session. Defaults to the currently active session when sessionId is omitted.',
            parameters: {
                type: 'object',
                properties: {
                    action: {
                        type: 'string',
                        enum: ['manage', 'observe', 'pause', 'resume', 'detach'],
                        description: 'Lease action: manage (full bot control), observe (read-only watch), pause (human soft takeover), resume (return control to bot), or detach (remove watch).',
                    },
                    botId: {
                        type: 'string',
                        description: 'Optional target Bot ID, slug, or display name. Can be omitted for pause/resume or when there is only one active Bot.',
                    },
                    sessionId: {
                        type: 'string',
                        description: 'Optional target session ID or name. Defaults to the active session.',
                    },
                    forceTransfer: {
                        type: 'boolean',
                        description: 'If true, transfers manage ownership when another Bot currently manages the session.',
                    },
                },
                required: ['action'],
                additionalProperties: false,
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'answerBotAsk',
            description:
                'Answer a pending Bot decision card (needs_you) by voice. Use when the user approves a recommended option, chooses an option by number/name, or speaks a custom decision for a Bot.',
            parameters: {
                type: 'object',
                properties: {
                    botId: {
                        type: 'string',
                        description: 'Optional Bot ID, slug, or display name. Omit when only one Bot has a pending decision.',
                    },
                    itemId: {
                        type: 'string',
                        description: 'Optional Bot item ID. Defaults to the latest pending decision for the Bot.',
                    },
                    decision: {
                        type: 'string',
                        description: 'Option label, 1-based option index (e.g. "1" or "2"), or spoken custom answer.',
                    },
                    useRecommended: {
                        type: 'boolean',
                        description: 'Set true when the user says "按推荐的来 / use recommended / go with the first option".',
                    },
                    note: {
                        type: 'string',
                        description: 'Optional extra note to include with the decision.',
                    },
                },
                required: [],
                additionalProperties: false,
            },
        },
    },
];

const VALID_TOOL_NAMES = new Set(TOOL_DEFINITIONS.map((t) => t.function.name));

export function isKnownTool(name: string): boolean {
    return VALID_TOOL_NAMES.has(name);
}
