import * as z from 'zod';
import { MODEL_LISTING_AGENTS } from './agentModels';
import { PermissionModeSchema } from './permissionModes';

// ─── Project Key Normalization ────────────────────────────────

export const ProjectSettingsKeySchema = z.object({
  machineId: z.string().trim().min(1),
  path: z.string().trim().min(1),
});
export type ProjectSettingsKey = z.infer<typeof ProjectSettingsKeySchema>;

/**
 * Normalizes a project directory path for stable cross-platform indexing.
 * - Trims surrounding whitespace
 * - Converts backslashes to forward slashes
 * - Collapses duplicate slashes (preserving leading UNC `//`)
 * - Strips trailing slashes except root `/` or drive root `C:/`
 */
export function normalizeProjectPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return '';
  }

  const slashNormalized = trimmed.replace(/\\/g, '/');
  const isUnc = slashNormalized.startsWith('//');
  const collapsed = isUnc
    ? '//' + slashNormalized.slice(2).replace(/\/{2,}/g, '/')
    : slashNormalized.replace(/\/{2,}/g, '/');

  if (collapsed === '/' || collapsed === '//' || /^[A-Za-z]:\/$/.test(collapsed)) {
    return collapsed;
  }

  return collapsed.replace(/\/+$/, '') || '/';
}

/**
 * Builds the canonical storage key `<machineId>:<normalizedPath>` used to index
 * Happy-managed project settings in E2E encrypted account settings.
 */
export function normalizeProjectSettingsKey(machineId: string, path: string): string {
  return `${machineId.trim()}:${normalizeProjectPath(path)}`;
}

/**
 * Parses a canonical `<machineId>:<path>` project settings key back into its components.
 */
export function parseProjectSettingsKey(key: string): ProjectSettingsKey | null {
  const separatorIndex = key.indexOf(':');
  if (separatorIndex <= 0) {
    return null;
  }
  const machineId = key.slice(0, separatorIndex).trim();
  const normalizedPath = normalizeProjectPath(key.slice(separatorIndex + 1));
  if (!machineId || !normalizedPath) {
    return null;
  }
  return { machineId, path: normalizedPath };
}

// ─── Happy-Managed Project Preferences (E2E Encrypted in App) ─

export const ProjectAgentSchema = z.enum(MODEL_LISTING_AGENTS);
export type ProjectAgent = z.infer<typeof ProjectAgentSchema>;

export const ProjectMcpOverrideSchema = z.enum(['inherit', 'on', 'off']);
export type ProjectMcpOverride = z.infer<typeof ProjectMcpOverrideSchema>;

export const ProjectEnvVarSchema = z.object({
  key: z.string().trim().min(1),
  value: z.string(),
  secret: z.boolean().optional(),
});
export type ProjectEnvVar = z.infer<typeof ProjectEnvVarSchema>;

/** Maximum length (after trimming) of a user-defined project display name. */
export const PROJECT_DISPLAY_NAME_MAX_LENGTH = 64;

export const ProjectManagedSettingsSchema = z.object({
  /**
   * User-defined project name shown across the app instead of the directory name.
   * Absent means "use the directory name". Worktrees inherit their repository's name.
   */
  displayName: z.string().trim().min(1).max(PROJECT_DISPLAY_NAME_MAX_LENGTH).optional(),
  defaultAgent: ProjectAgentSchema.optional(),
  defaultModelMode: z.string().min(1).optional(),
  defaultPermissionMode: PermissionModeSchema.optional(),
  mcpOverrides: z.record(z.string().min(1), ProjectMcpOverrideSchema).optional(),
  envVars: z.array(ProjectEnvVarSchema).optional(),
  updatedAt: z.number().optional(),
});
export type ProjectManagedSettings = z.infer<typeof ProjectManagedSettingsSchema>;

export const ProjectManagedSettingsMapSchema = z.record(z.string(), ProjectManagedSettingsSchema);
export type ProjectManagedSettingsMap = z.infer<typeof ProjectManagedSettingsMapSchema>;

// ─── Daemon RPC Constants ─────────────────────────────────────

export const PROJECT_CONFIG_INSPECT_RPC = 'project-config-inspect';
export const PROJECT_CONFIG_MUTATE_RPC = 'project-config-mutate';

export const CLAUDE_MEMORY_INDEX_LINE_LIMIT = 200;
export const CLAUDE_MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'] as const;
export type ClaudeMemoryType = typeof CLAUDE_MEMORY_TYPES[number];

export const PROJECT_INSTRUCTION_ROOT_FILES = [
  'CLAUDE.md',
  'CLAUDE.local.md',
  'AGENTS.md',
  'AGENTS.override.md',
  'GEMINI.md',
] as const;

export const PROJECT_INSTRUCTION_RULE_DIRS = [
  '.claude/rules',
  '.agents/rules',
  '.qoder/rules',
] as const;

export const PROJECT_PERMISSION_SOURCE_FILES = [
  '.claude/settings.local.json',
  '.claude/settings.json',
  '.qoder/settings.local.json',
  '.qoder/settings.json',
] as const;

export const PROJECT_EDITABLE_PERMISSION_SOURCE_FILES = [
  '.claude/settings.local.json',
  '.qoder/settings.local.json',
] as const;

export const PROJECT_SKILL_SOURCE_DIRS = [
  '.claude/skills',
  '.agents/skills',
  '.agent/skills',
  '_agents/skills',
  '_agent/skills',
  '.dsh/skills',
  '.qoder/skills',
  '.gemini/skills',
] as const;

// ─── Inspect Schemas ──────────────────────────────────────────

export const ProjectClaudeMemoryFileSchema = z.object({
  filename: z.string().min(1),
  name: z.string(),
  title: z.string(),
  description: z.string().optional(),
  type: z.string().optional(),
  content: z.string(),
  updatedAt: z.number(),
  isIndex: z.boolean(),
  truncated: z.boolean().optional(),
});
export type ProjectClaudeMemoryFile = z.infer<typeof ProjectClaudeMemoryFileSchema>;

export const ProjectClaudeMemoriesSnapshotSchema = z.object({
  memoryDir: z.string(),
  encodedProjectId: z.string(),
  indexExists: z.boolean(),
  indexLineCount: z.number().int().nonnegative(),
  indexLineLimit: z.number().int().positive(),
  files: z.array(ProjectClaudeMemoryFileSchema),
});
export type ProjectClaudeMemoriesSnapshot = z.infer<typeof ProjectClaudeMemoriesSnapshotSchema>;

export const ProjectInstructionFileSchema = z.object({
  relativePath: z.string().min(1),
  exists: z.boolean(),
  symlinkTo: z.string().optional(),
  agents: z.array(ProjectAgentSchema),
  content: z.string().optional(),
  truncated: z.boolean().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  updatedAt: z.number().optional(),
});
export type ProjectInstructionFile = z.infer<typeof ProjectInstructionFileSchema>;

export const ProjectTrustAgentSchema = z.enum(['claude', 'codex', 'gemini']);
export type ProjectTrustAgent = z.infer<typeof ProjectTrustAgentSchema>;

export const ProjectTrustStatusSchema = z.enum(['trusted', 'untrusted', 'unset']);
export type ProjectTrustStatus = z.infer<typeof ProjectTrustStatusSchema>;

export const ProjectTrustStateSchema = z.object({
  agent: ProjectTrustAgentSchema,
  status: ProjectTrustStatusSchema,
  trusted: z.boolean(),
  sourcePath: z.string(),
  rawValue: z.union([z.string(), z.boolean()]).optional(),
  matchedPath: z.string().optional(),
});
export type ProjectTrustState = z.infer<typeof ProjectTrustStateSchema>;

export const ProjectPermissionDecisionSchema = z.enum(['allow', 'deny', 'ask']);
export type ProjectPermissionDecision = z.infer<typeof ProjectPermissionDecisionSchema>;

export const ProjectPermissionSourceFileSchema = z.enum(PROJECT_PERMISSION_SOURCE_FILES);
export type ProjectPermissionSourceFile = z.infer<typeof ProjectPermissionSourceFileSchema>;

export const ProjectEditablePermissionSourceFileSchema = z.enum(PROJECT_EDITABLE_PERMISSION_SOURCE_FILES);
export type ProjectEditablePermissionSourceFile = z.infer<typeof ProjectEditablePermissionSourceFileSchema>;

export const ProjectPermissionRuleSchema = z.object({
  agent: z.enum(['claude', 'qoder']),
  sourceFile: ProjectPermissionSourceFileSchema,
  decision: ProjectPermissionDecisionSchema,
  rule: z.string(),
  editable: z.boolean(),
});
export type ProjectPermissionRule = z.infer<typeof ProjectPermissionRuleSchema>;

export const ProjectRepoMcpTransportSchema = z.enum([
  'stdio',
  'http',
  'sse',
  'streamable-http',
  'unknown',
]);
export type ProjectRepoMcpTransport = z.infer<typeof ProjectRepoMcpTransportSchema>;

export const ProjectRepoMcpServerSummarySchema = z.object({
  name: z.string().min(1),
  transport: ProjectRepoMcpTransportSchema,
  command: z.string().optional(),
  url: z.string().optional(),
  disabled: z.boolean().optional(),
});
export type ProjectRepoMcpServerSummary = z.infer<typeof ProjectRepoMcpServerSummarySchema>;

export const ProjectRepoMcpConfigSchema = z.object({
  relativePath: z.string().min(1),
  agents: z.array(ProjectAgentSchema),
  servers: z.array(ProjectRepoMcpServerSummarySchema),
});
export type ProjectRepoMcpConfig = z.infer<typeof ProjectRepoMcpConfigSchema>;

export const ProjectSkillSourceDirSchema = z.enum(PROJECT_SKILL_SOURCE_DIRS);
export type ProjectSkillSourceDir = z.infer<typeof ProjectSkillSourceDirSchema>;

export const ProjectSkillSummarySchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  relativePath: z.string().min(1),
  sourceDir: ProjectSkillSourceDirSchema,
  agents: z.array(ProjectAgentSchema),
});
export type ProjectSkillSummary = z.infer<typeof ProjectSkillSummarySchema>;

export const ProjectConfigInspectRequestSchema = z.object({
  directory: z.string().trim().min(1),
});
export type ProjectConfigInspectRequest = z.infer<typeof ProjectConfigInspectRequestSchema>;

export const ProjectConfigInspectResponseSchema = z.object({
  directory: z.string(),
  repoRoot: z.string().optional(),
  inspectedAt: z.number(),
  claudeMemories: ProjectClaudeMemoriesSnapshotSchema,
  instructionFiles: z.array(ProjectInstructionFileSchema),
  trustStates: z.array(ProjectTrustStateSchema),
  permissionRules: z.array(ProjectPermissionRuleSchema),
  repoMcpConfigs: z.array(ProjectRepoMcpConfigSchema),
  skills: z.array(ProjectSkillSummarySchema),
});
export type ProjectConfigInspectResponse = z.infer<typeof ProjectConfigInspectResponseSchema>;

// ─── Mutate Schemas ───────────────────────────────────────────

export const ProjectConfigMutateActionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('claudeMemoryAdd'),
    filename: z.string().trim().min(1),
    name: z.string().trim().min(1).optional(),
    description: z.string().trim().optional(),
    memoryType: z.string().trim().min(1).optional(),
    content: z.string(),
    indexLine: z.string().trim().min(1).optional(),
  }),
  z.object({
    type: z.literal('claudeMemoryUpdate'),
    filename: z.string().trim().min(1),
    content: z.string(),
  }),
  z.object({
    type: z.literal('claudeMemoryDelete'),
    filename: z.string().trim().min(1),
  }),
  z.object({
    type: z.literal('instructionSave'),
    relativePath: z.string().trim().min(1),
    content: z.string(),
  }),
  z.object({
    type: z.literal('trustSet'),
    agent: ProjectTrustAgentSchema,
    trusted: z.boolean(),
  }),
  z.object({
    type: z.literal('permissionRuleRemove'),
    sourceFile: ProjectEditablePermissionSourceFileSchema,
    decision: ProjectPermissionDecisionSchema,
    rule: z.string().min(1),
  }),
]);
export type ProjectConfigMutateAction = z.infer<typeof ProjectConfigMutateActionSchema>;

export const ProjectConfigMutateRequestSchema = z.object({
  directory: z.string().trim().min(1),
  action: ProjectConfigMutateActionSchema,
});
export type ProjectConfigMutateRequest = z.infer<typeof ProjectConfigMutateRequestSchema>;

export const ProjectConfigMutateErrorCodeSchema = z.enum([
  'invalid_request',
  'path_violation',
  'symlink_not_allowed',
  'not_found',
  'already_exists',
  'io_error',
]);
export type ProjectConfigMutateErrorCode = z.infer<typeof ProjectConfigMutateErrorCodeSchema>;

export const ProjectConfigMutateResponseSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    changed: z.boolean(),
    snapshot: ProjectConfigInspectResponseSchema,
  }),
  z.object({
    ok: z.literal(false),
    code: ProjectConfigMutateErrorCodeSchema,
    error: z.string(),
  }),
]);
export type ProjectConfigMutateResponse = z.infer<typeof ProjectConfigMutateResponseSchema>;
