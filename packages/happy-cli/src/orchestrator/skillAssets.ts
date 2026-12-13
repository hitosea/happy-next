/**
 * Bundled orchestrator skill + command assets for controller sessions.
 *
 * These strings are synced to the Claude / Codex / Qoder / Antigravity config dirs at startup by
 * skillSync.ts, so that the single `orchestrator` skill is available out of the box (and expanded
 * directly by Happy CLI on agents without file-based skill discovery). They are embedded as strings
 * (not shipped files) so they travel inside the bundled dist with no runtime asset-path concerns.
 *
 * Edit here — the on-disk copies are content-compared, and Happy only overwrites a file it owns
 * or an unmarked file from before the fixed adoption cutoff (see `utils/managedAsset.ts`).
 */

import { managedAssetMarker } from '@/utils/managedAsset';

export { ORCHESTRATOR_PROVIDERS, type OrchestratorProvider } from './common';

export const ORCHESTRATOR_COMMAND_NAME = 'orchestrator';

export const ORCHESTRATOR_COMMAND_DESCRIPTION =
  'Act as the commander and delegate work to one or more first-class AI subsessions via happy subsession across installed providers. Use when the user wants to delegate tasks to subsessions, run several tasks in parallel, fan work out to multiple AIs, compare providers, or invokes /orchestrator.';

// NOTE: keep this bundled public description stable and single-line so it remains compatible with
// every client that consumes the generated skill, including clients with minimal frontmatter parsers.
const ORCHESTRATOR_PUBLIC_MODE = `- **Scope & triage**: If selected implicitly, apply delegation only to the current task and its direct follow-up; do not carry it into unrelated topics. If invoked via \`/orchestrator\` or requested explicitly, stay in this mode for related work until the user explicitly exits. Handle trivial questions or quick lookups directly instead of spawning subsessions.`;

const ORCHESTRATOR_EXPLICIT_MODE = `- **Scope & triage**: The user explicitly entered delegation mode; stay in this mode for related follow-up work until the user explicitly exits. Handle trivial questions or quick lookups directly instead of spawning subsessions.`;

const ORCHESTRATOR_CORE_GUIDANCE = `- **Single entry point**: Delegate AI work exclusively through \`happy subsession\`—do not mix in provider-native subagent or Task tools because they will not appear in Happy's session tree. Run \`happy context\` before the first dispatch unless fresh context is already available, and omit \`--agent\` and \`--model\` unless the user specifies one or asks to compare providers/models (omitting \`--agent\` inherits the parent session's agent).
- **Specify intent, not implementation**: Treat subsessions as capable peers. Keep prompts concise, self-contained, and outcome-driven—state the goal, relevant context pointers, scope/constraints, and expected deliverable/evidence, while leaving investigation paths and solution design to the subsession. Do not pre-read the codebase to prescribe a detailed solution unless the user explicitly requested it or parallel subsessions must share an exact contract.
- **Isolate, reuse, and verify**: Pass \`--use-worktree\` for parallel edits on the same repository. Reuse an existing subsession via \`happy subsession send\` for follow-ups or fixes instead of spawning a duplicate. On failure, inspect with \`happy subsession read\` before steering or reporting—never blindly retry unchanged dispatches. Verify returned evidence and synthesize one coherent answer for the user.`;

export const ORCHESTRATOR_SKILL_MD = `---
name: ${ORCHESTRATOR_COMMAND_NAME}
description: ${ORCHESTRATOR_COMMAND_DESCRIPTION}
---
${managedAssetMarker(ORCHESTRATOR_COMMAND_NAME)}

# Subsession Delegation

${ORCHESTRATOR_PUBLIC_MODE}
${ORCHESTRATOR_CORE_GUIDANCE}
`;

export function buildOrchestratorCommandPrompt(task: string = '$ARGUMENTS'): string {
  const trimmed = task.trim();
  const taskSection = trimmed.length > 0
    ? `Task:\n\n${trimmed}`
    : 'If no task is given, use the current conversation context or ask the user what to delegate.';
  return `The user explicitly invoked /${ORCHESTRATOR_COMMAND_NAME} to delegate work via \`happy subsession\`.

${taskSection}

${ORCHESTRATOR_EXPLICIT_MODE}
${ORCHESTRATOR_CORE_GUIDANCE}`;
}
