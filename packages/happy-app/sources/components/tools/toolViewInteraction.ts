import type { ToolCall } from '@/sync/typesMessage';
import { getOrchestratorToolNavigationTarget, type OrchestratorToolNavigationTarget } from './orchestratorRunId';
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
 * In `readOnly` mode (public share pages), session-scoped routes (`/session/:id/message/:messageId`,
 * `/session/:id/tool-diff`, `/orchestrator/...`) and permission buttons are unavailable because the
 * viewer has no local session state or auth. Self-contained HTML previews (`preview_html`) remain
 * clickable since their payload lives inside the tool call itself.
 */
export function resolveToolViewInteraction(params: {
    tool: ToolCall;
    sessionId?: string;
    messageId?: string;
    hasCustomOnPress: boolean;
    readOnly?: boolean;
}): ToolViewInteraction {
    const { tool, sessionId, messageId, hasCustomOnPress, readOnly = false } = params;
    const orchestratorNavigationTarget = readOnly ? null : getOrchestratorToolNavigationTarget(tool);
    const previewHtmlInput = getPreviewHtmlInput(tool);
    const canOpenMessageDetail = !readOnly && !!(sessionId && messageId);
    const primaryNavigationTarget = orchestratorNavigationTarget || previewHtmlInput;

    return {
        orchestratorNavigationTarget,
        previewHtmlInput,
        canOpenMessageDetail,
        isPressable: !!(hasCustomOnPress || primaryNavigationTarget || canOpenMessageDetail),
        showMessageDetailButton: !!(primaryNavigationTarget && canOpenMessageDetail),
        showPermissionFooter: !readOnly && !!(tool.permission && sessionId && tool.name !== 'AskUserQuestion'),
        childSessionId: readOnly ? undefined : sessionId,
    };
}
