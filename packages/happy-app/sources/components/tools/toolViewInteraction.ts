import type { ToolCall } from '@/sync/typesMessage';
import { getOrchestratorToolNavigationTarget, isLegacyOrchestratorTool, type OrchestratorToolNavigationTarget } from './orchestratorRunId';
import { getPreviewHtmlInput, type PreviewHtmlInput } from './previewHtmlInput';

export type ToolViewInteraction = {
    orchestratorNavigationTarget: OrchestratorToolNavigationTarget | null;
    previewHtmlInput: PreviewHtmlInput | null;
    canOpenMessageDetail: boolean;
    isPressable: boolean;
    showMessageDetailButton: boolean;
    showPermissionFooter: boolean;
    childSessionId: string | undefined;
};

/**
 * Resolves what a `ToolView` may navigate to or act on.
 *
 * - In `readOnly` mode (public share pages), session-scoped routes and permission buttons are unavailable.
 * - Legacy AI orchestrator cards (`orchestrator_submit`, `pend`, `list`, `send_message`, `cancel`) stay
 *   visible inline for old session transcripts, but click-through navigation is disabled now that the
 *   standalone `/orchestrator` pages have been retired.
 * - Self-contained HTML previews (`preview_html`) remain clickable since their payload lives inside the tool call.
 */
export function resolveToolViewInteraction(params: {
    tool: ToolCall;
    sessionId?: string;
    messageId?: string;
    hasCustomOnPress: boolean;
    readOnly?: boolean;
}): ToolViewInteraction {
    const { tool, sessionId, messageId, hasCustomOnPress, readOnly = false } = params;
    const isLegacyOrch = isLegacyOrchestratorTool(tool);
    const orchestratorNavigationTarget = readOnly ? null : getOrchestratorToolNavigationTarget(tool);
    const previewHtmlInput = getPreviewHtmlInput(tool);
    const canOpenMessageDetail = !readOnly && !isLegacyOrch && !!(sessionId && messageId);
    const primaryNavigationTarget = orchestratorNavigationTarget || previewHtmlInput;

    return {
        orchestratorNavigationTarget,
        previewHtmlInput,
        canOpenMessageDetail,
        isPressable: isLegacyOrch ? false : !!(hasCustomOnPress || primaryNavigationTarget || canOpenMessageDetail),
        showMessageDetailButton: !!(primaryNavigationTarget && canOpenMessageDetail),
        showPermissionFooter: !readOnly && !!(tool.permission && sessionId && tool.name !== 'AskUserQuestion'),
        childSessionId: readOnly ? undefined : sessionId,
    };
}
