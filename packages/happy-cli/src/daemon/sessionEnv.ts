import { ANTIGRAVITY_RESUME_SESSION_ID_ENV } from '@/antigravity/constants';
import { DEEPSEEK_RESUME_SESSION_ID_ENV } from '@/deepseek/constants';
import {
  DEEPSEEK_INTERACTIVE_TOOLS_ENV,
  DEEPSEEK_STEER_PORT_ENV,
  DEEPSEEK_STEER_TOKEN_ENV,
} from '@/deepseek/steering';
import { QODER_BUILD_ENV, QODER_RESUME_SESSION_ID_ENV } from '@/qoder/constants';
import { APPEND_SYSTEM_PROMPT_ENV } from '@/agent/acp/sessionInstructions';

// Variables that belong to one Happy session. A daemon started from inside a session — `happy
// daemon start` run by the agent, or by a script it ran — inherits them, and every session it
// spawns would then resume that session under its title.
//
// Keep this list to Happy's own session state. Agent runtime variables (ANTIGRAVITY_*, CODEX_*,
// DSH_*, ...) belong to each agent and are not enumerated here. New Happy session fields must use
// the HAPPY_SESSION_* or HAPPY_SUBSESSION_* prefix, which the namespace sweep below clears
// automatically.
const happyLegacySessionEnvKeys: readonly string[] = [
  'HAPPY_CLAUDE_RESUME_SESSION_ID',
  'HAPPY_CLAUDE_SKIP_FORK_SESSION',
  'HAPPY_CLAUDE_BACKFILL',
  'HAPPY_CLAUDE_BACKFILL_MAX_USER_MESSAGES',
  'HAPPY_GEMINI_RESUME_SESSION_ID',
  'HAPPY_GEMINI_BACKFILL',
  ANTIGRAVITY_RESUME_SESSION_ID_ENV,
  DEEPSEEK_RESUME_SESSION_ID_ENV,
  QODER_RESUME_SESSION_ID_ENV,
  'HAPPY_CODEX_RESUME_FILE',
  'HAPPY_CODEX_BACKFILL',
  'HAPPY_INITIAL_PERMISSION_MODE',
  'HAPPY_INITIAL_MODEL_MODE',
  'HAPPY_INITIAL_NOTIFICATIONS_MUTED',
  QODER_BUILD_ENV,
  DEEPSEEK_STEER_PORT_ENV,
  DEEPSEEK_STEER_TOKEN_ENV,
  DEEPSEEK_INTERACTIVE_TOOLS_ENV,
  'HAPPY_HTTP_MCP_URL',
  APPEND_SYSTEM_PROMPT_ENV,
  'HAPPY_FORKED_FROM_SESSION_ID',
  'HAPPY_FORKED_FROM_TITLE',
  'HAPPY_FORKED_FROM_CONTEXT_WINDOW_SIZE',
  'HAPPY_WORKTREE_BASE_PATH',
  'HAPPY_WORKTREE_BRANCH_NAME',
  'HAPPY_WORKSPACE_REPOS',
  'HAPPY_WORKSPACE_PATH',
  'HAPPY_EXTRA_MCP_SERVERS',
  'HAPPY_SCHEDULED_TASK_BOOTSTRAP',
  // Claude Code's own session runtime, kept here because Claude has no adapter-level cleanup.
  'CLAUDECODE',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EXECPATH',
];

// Legacy global/host-level peer policy settings that share the HAPPY_SESSION_ prefix.
// Explicitly preserved so machine-wide daemon configurations (e.g. systemd env) keep working.
const preservedHappySessionEnvKeys: ReadonlySet<string> = new Set([
  'HAPPY_SESSION_PEER_PRIVATE',
  'HAPPY_SESSION_PEER_MAX_HOPS',
]);

/** Removes the variables of the session the daemon may have been started from. */
export function dropSessionEnv(env: NodeJS.ProcessEnv): void {
  for (const key of happyLegacySessionEnvKeys) {
    delete env[key];
  }
  // Session-scoped namespaces grow over time; clear them so new fields cannot leak.
  for (const key of Object.keys(env)) {
    if (key.startsWith('HAPPY_SUBSESSION_') || key.startsWith('HAPPY_WAKE_')) {
      delete env[key];
    } else if (key.startsWith('HAPPY_SESSION_') && !preservedHappySessionEnvKeys.has(key)) {
      delete env[key];
    }
  }
}
