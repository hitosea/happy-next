/**
 * Codex Permission Handler
 *
 * Handles tool permission requests and responses for Codex sessions.
 * Extends BasePermissionHandler with Codex-specific configuration.
 */

import { logger } from "@/ui/logger";
import { ApiSessionClient } from "@/api/apiSession";
import { PushNotificationClient } from "@/api/pushNotifications";
import type { PermissionMode } from '@/api/types';
import { HAPPY_TOOLS_APPROVED_WITHOUT_ASKING } from '@/agent/mcp/happyToolsApproved';
import { isAutoApprovedHappyCliToolCall } from '@/cli/happyCliPermissions';
import {
    BasePermissionHandler,
    NON_AUTO_APPROVABLE_PERMISSION_TOOLS,
    PermissionResult,
    PendingRequest
} from '@/utils/BasePermissionHandler';

// Re-export types for backwards compatibility
export type { PermissionResult, PendingRequest };

/**
 * Codex-specific permission handler.
 */
export class CodexPermissionHandler extends BasePermissionHandler {
    private currentPermissionMode: PermissionMode = 'default';

    constructor(session: ApiSessionClient, pushClient: PushNotificationClient) {
        super(session, pushClient);
    }

    protected getLogPrefix(): string {
        return '[Codex]';
    }

    protected getAgentName(): string {
        return 'Codex';
    }

    setPermissionMode(mode: PermissionMode): void {
        this.currentPermissionMode = mode;
        logger.debug(`${this.getLogPrefix()} Permission mode set to: ${mode}`);
        if (mode === 'full-auto') {
            this.approvePendingRequests('full-auto', 'approved_for_session');
        }
    }

    private shouldAutoApprove(toolName: string, toolCallId: string): boolean {
        // User-input / plan-review requests always need an explicit answer, even in full-auto mode.
        if (NON_AUTO_APPROVABLE_PERMISSION_TOOLS.has(toolName)) {
            return false;
        }

        const alwaysAutoApproveNames = [...HAPPY_TOOLS_APPROVED_WITHOUT_ASKING, 'CodexReasoning', 'think', 'save_memory'];
        const alwaysAutoApproveIds = ['change_title', 'preview_html', 'send_file', 'save_memory'];

        if (alwaysAutoApproveNames.some(name => toolName.toLowerCase().includes(name.toLowerCase()))) {
            return true;
        }
        if (alwaysAutoApproveIds.some(id => toolCallId.toLowerCase().includes(id.toLowerCase()))) {
            return true;
        }

        switch (this.currentPermissionMode) {
            case 'full-auto':
                return true;
            // 'on-failure' (自动审查) hands approvals to Codex's reviewer subagent, so it falls
            // through to asking: whatever still reaches us is one the user has to decide.
            case 'read-only': {
                const writeTools = ['write', 'edit', 'create', 'delete', 'patch', 'fs-edit'];
                return !writeTools.some(wt => toolName.toLowerCase().includes(wt));
            }
            case 'default':
            default:
                return false;
        }
    }

    /**
     * Handle a tool permission request
     * @param toolCallId - The unique ID of the tool call
     * @param toolName - The name of the tool being called
     * @param input - The input parameters for the tool
     * @returns Promise resolving to permission result
     */
    async handleToolCall(
        toolCallId: string,
        toolName: string,
        input: unknown
    ): Promise<PermissionResult> {
        if (this.shouldAutoApprove(toolName, toolCallId) || isAutoApprovedHappyCliToolCall(toolName, input)) {
            logger.debug(`${this.getLogPrefix()} Auto-approving tool ${toolName} (${toolCallId}) in ${this.currentPermissionMode} mode`);

            this.session.updateAgentState((currentState) => ({
                ...currentState,
                completedRequests: {
                    ...currentState.completedRequests,
                    [toolCallId]: {
                        tool: toolName,
                        createdAt: Date.now(),
                        completedAt: Date.now(),
                        status: 'approved',
                        decision: this.currentPermissionMode === 'full-auto' ? 'approved_for_session' : 'approved'
                    }
                }
            }));

            return {
                decision: this.currentPermissionMode === 'full-auto' ? 'approved_for_session' : 'approved'
            };
        }

        return new Promise<PermissionResult>((resolve, reject) => {
            // Store the pending request
            this.pendingRequests.set(toolCallId, {
                resolve,
                reject,
                toolName,
                input
            });

            // Update agent state with pending request
            this.addPendingRequestToState(toolCallId, toolName, input);

            logger.debug(`${this.getLogPrefix()} Permission request sent for tool: ${toolName} (${toolCallId}) in ${this.currentPermissionMode} mode`);
        });
    }
}
