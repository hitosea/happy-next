import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import {
  CLAUDE_MEMORY_INDEX_LINE_LIMIT,
  MODEL_LISTING_AGENTS,
  PROJECT_EDITABLE_PERMISSION_SOURCE_FILES,
  type ProjectAgent,
  type ProjectClaudeMemoriesSnapshot,
  type ProjectClaudeMemoryFile,
  type ProjectConfigInspectResponse,
  type ProjectConfigMutateAction,
  type ProjectConfigMutateErrorCode,
  type ProjectConfigMutateResponse,
  type ProjectInstructionFile,
  type ProjectPermissionDecision,
  type ProjectPermissionRule,
  type ProjectPermissionSourceFile,
  type ProjectRepoMcpConfig,
  type ProjectRepoMcpServerSummary,
  type ProjectRepoMcpTransport,
  type ProjectSkillSourceDir,
  type ProjectSkillSummary,
  type ProjectTrustAgent,
  type ProjectTrustState,
} from 'happy-wire';

const PROJECT_AGENT_ORDER = new Map<ProjectAgent, number>(
  MODEL_LISTING_AGENTS.map((agent, index) => [agent, index]),
);

function sortProjectAgents(agents: ProjectAgent[]): ProjectAgent[] {
  return [...agents].sort(
    (a, b) => (PROJECT_AGENT_ORDER.get(a) ?? Number.MAX_SAFE_INTEGER) - (PROJECT_AGENT_ORDER.get(b) ?? Number.MAX_SAFE_INTEGER),
  );
}
import { getCodexHomeDir } from '@/codex/utils/codexHome';
import { parseMarkdownFrontmatter, readYamlString } from '@/utils/yaml';

const MAX_READ_BYTES = 128 * 1024;

export interface ProjectConfigHostOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

class ProjectConfigError extends Error {
  constructor(
    public readonly code: ProjectConfigMutateErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ProjectConfigError';
  }
}

const ROOT_INSTRUCTION_SPECS: ReadonlyArray<{
  relativePath: string;
  agents: ProjectAgent[];
}> = [
  { relativePath: 'CLAUDE.md', agents: ['claude'] },
  { relativePath: 'CLAUDE.local.md', agents: ['claude'] },
  { relativePath: 'AGENTS.md', agents: ['codex', 'antigravity', 'deepseek', 'qoder'] },
  { relativePath: 'AGENTS.override.md', agents: ['codex'] },
  { relativePath: 'GEMINI.md', agents: ['antigravity', 'gemini'] },
];

const RULE_DIR_SPECS: ReadonlyArray<{
  dir: string;
  agents: ProjectAgent[];
}> = [
  { dir: '.claude/rules', agents: ['claude'] },
  { dir: '.agents/rules', agents: ['codex', 'antigravity', 'deepseek', 'qoder'] },
  { dir: '.qoder/rules', agents: ['qoder'] },
];

const PERMISSION_FILE_SPECS: ReadonlyArray<{
  sourceFile: ProjectPermissionSourceFile;
  agent: 'claude' | 'qoder';
  editable: boolean;
}> = [
  { sourceFile: '.claude/settings.local.json', agent: 'claude', editable: true },
  { sourceFile: '.claude/settings.json', agent: 'claude', editable: false },
  { sourceFile: '.qoder/settings.local.json', agent: 'qoder', editable: true },
  { sourceFile: '.qoder/settings.json', agent: 'qoder', editable: false },
];

const SKILL_DIR_SPECS: ReadonlyArray<{
  sourceDir: ProjectSkillSourceDir;
  agents: ProjectAgent[];
}> = [
  { sourceDir: '.claude/skills', agents: ['claude', 'qoder'] },
  { sourceDir: '.agents/skills', agents: ['claude', 'codex', 'antigravity', 'deepseek', 'qoder', 'gemini'] },
  { sourceDir: '.agent/skills', agents: ['antigravity'] },
  { sourceDir: '_agents/skills', agents: ['antigravity'] },
  { sourceDir: '_agent/skills', agents: ['antigravity'] },
  { sourceDir: '.dsh/skills', agents: ['deepseek'] },
  { sourceDir: '.qoder/skills', agents: ['qoder'] },
  { sourceDir: '.gemini/skills', agents: ['gemini'] },
];

const ALLOWED_ROOT_INSTRUCTIONS = new Set(ROOT_INSTRUCTION_SPECS.map((spec) => spec.relativePath));
const ALLOWED_EDITABLE_PERMISSION_FILES = new Set<string>(PROJECT_EDITABLE_PERMISSION_SOURCE_FILES);
const SAFE_MEMORY_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.md$/;
const SAFE_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

// ─── Path & Filesystem Safety Helpers ─────────────────────────

/**
 * Matches Claude Code's project directory encoding (`packages/happy-cli/src/claude/utils/path.ts`).
 */
export function encodeClaudeProjectId(workingDirectory: string): string {
  return resolve(workingDirectory).replace(/[^a-zA-Z0-9-]/g, '-');
}

function getClaudeConfigDir(homeDir: string, env: NodeJS.ProcessEnv): string {
  return env.CLAUDE_CONFIG_DIR?.trim() || join(homeDir, '.claude');
}

function getClaudeJsonPath(homeDir: string, env: NodeJS.ProcessEnv): string {
  const override = env.CLAUDE_CONFIG_DIR?.trim();
  return override ? join(override, '.claude.json') : join(homeDir, '.claude.json');
}

function getGeminiTrustedFoldersPath(homeDir: string, env: NodeJS.ProcessEnv): string {
  const geminiHome = env.GEMINI_CLI_HOME?.trim();
  const geminiDir = geminiHome ? join(geminiHome, '.gemini') : join(homeDir, '.gemini');
  return join(geminiDir, 'trustedFolders.json');
}

function isInsideRoot(rootRealPath: string, candidatePath: string): boolean {
  const rel = relative(rootRealPath, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function resolveProjectDirectory(directory: string): { resolvedDir: string; realDir: string } {
  const trimmed = directory.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new ProjectConfigError('invalid_request', 'Invalid project directory');
  }
  const resolvedDir = resolve(trimmed);
  let stats;
  try {
    stats = statSync(resolvedDir);
  } catch {
    throw new ProjectConfigError('not_found', `Project directory does not exist: ${resolvedDir}`);
  }
  if (!stats.isDirectory()) {
    throw new ProjectConfigError('invalid_request', `Path is not a directory: ${resolvedDir}`);
  }
  return {
    resolvedDir,
    realDir: realpathSync(resolvedDir),
  };
}

function findGitRoot(cwd: string): string | undefined {
  try {
    const out = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

function validateRelativePosixPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\\') || trimmed.startsWith('/')) {
    throw new ProjectConfigError('path_violation', `Invalid relative path: ${rawPath}`);
  }
  const segments = trimmed.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new ProjectConfigError('path_violation', `Path traversal is not allowed: ${rawPath}`);
  }
  return segments.join('/');
}

/**
 * Ensures `relativePosixPath` stays strictly inside `rootRealPath`, refusing path traversal,
 * symlinked ancestor directories escaping `rootRealPath`, and symlinked target files.
 */
function assertSafeProjectWriteTarget(
  rootRealPath: string,
  relativePosixPath: string,
): string {
  const normalized = validateRelativePosixPath(relativePosixPath);
  const segments = normalized.split('/');
  let current = rootRealPath;

  for (let i = 0; i < segments.length; i++) {
    const isLast = i === segments.length - 1;
    current = join(current, segments[i]);
    if (!isInsideRoot(rootRealPath, current)) {
      throw new ProjectConfigError('path_violation', `Path escapes project root: ${relativePosixPath}`);
    }

    let lstat;
    try {
      lstat = lstatSync(current);
    } catch {
      // Does not exist yet; remaining segments will be created inside root.
      continue;
    }

    if (lstat.isSymbolicLink()) {
      if (isLast) {
        throw new ProjectConfigError(
          'symlink_not_allowed',
          `Refusing to write through symbolic link: ${relativePosixPath}`,
        );
      }
      let resolved: string;
      try {
        resolved = realpathSync(current);
      } catch {
        throw new ProjectConfigError(
          'symlink_not_allowed',
          `Refusing to traverse broken symbolic link: ${relativePosixPath}`,
        );
      }
      if (!isInsideRoot(rootRealPath, resolved)) {
        throw new ProjectConfigError(
          'symlink_not_allowed',
          `Symbolic link escapes project root: ${relativePosixPath}`,
        );
      }
      throw new ProjectConfigError(
        'symlink_not_allowed',
        `Refusing to write through symbolic link directory: ${relativePosixPath}`,
      );
    }

    if (!isLast && !lstat.isDirectory()) {
      throw new ProjectConfigError('path_violation', `Parent path is not a directory: ${relativePosixPath}`);
    }
    if (isLast && lstat.isDirectory()) {
      throw new ProjectConfigError('path_violation', `Target path is a directory: ${relativePosixPath}`);
    }
  }

  return join(rootRealPath, ...segments);
}

function assertSafeRootSubdir(baseRealPath: string, targetPath: string): void {
  const rel = relative(baseRealPath, targetPath);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new ProjectConfigError('path_violation', 'Path escapes allowed root directory');
  }
  const segments = rel ? rel.split(/[\\/]/).filter(Boolean) : [];
  let current = baseRealPath;
  for (const seg of segments) {
    current = join(current, seg);
    if (!existsSync(current)) continue;
    const lstat = lstatSync(current);
    if (lstat.isSymbolicLink()) {
      let resolved: string;
      try {
        resolved = realpathSync(current);
      } catch {
        throw new ProjectConfigError('symlink_not_allowed', `Broken symbolic link in path: ${current}`);
      }
      if (!isInsideRoot(baseRealPath, resolved)) {
        throw new ProjectConfigError('symlink_not_allowed', `Symbolic link escapes root directory: ${current}`);
      }
    }
  }
}

function atomicWriteFile(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.happy-tmp-${process.pid}-${Date.now()}-${randomUUID()}`);
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx' });
    renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // Best-effort cleanup
    }
    throw error;
  }
}

function readUtf8WithLimit(
  filePath: string,
  maxBytes = MAX_READ_BYTES,
): { content: string; truncated: boolean; sizeBytes: number } {
  const buffer = readFileSync(filePath);
  const sizeBytes = buffer.byteLength;
  if (sizeBytes <= maxBytes) {
    return {
      content: buffer.toString('utf8'),
      truncated: false,
      sizeBytes,
    };
  }
  return {
    content: buffer.subarray(0, maxBytes).toString('utf8'),
    truncated: true,
    sizeBytes,
  };
}

function countTextLines(content: string): number {
  if (!content) return 0;
  const normalized = content.replace(/\r\n/g, '\n');
  const trimmedTrailing = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  if (!trimmedTrailing) return 0;
  return trimmedTrailing.split('\n').length;
}

function extractFirstMarkdownHeading(markdown: string): string | undefined {
  const withoutFrontmatter = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  const match = withoutFrontmatter.match(/^\s*#\s+(.+?)\s*$/m);
  return match?.[1]?.trim() || undefined;
}

function readJsonRecordSafe(filePath: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function hasSymlinkedAncestor(rootRealPath: string, fullPath: string): string | undefined {
  const rel = relative(rootRealPath, fullPath);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined;
  const segments = rel.split(/[\\/]/).filter(Boolean);
  let current = rootRealPath;
  for (let i = 0; i < segments.length - 1; i++) {
    current = join(current, segments[i]);
    try {
      const lst = lstatSync(current);
      if (lst.isSymbolicLink()) {
        return readlinkSync(current);
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

// ─── 1. Claude Auto-Memories ──────────────────────────────────

function resolveClaudeMemoryLocation(
  resolvedDir: string,
  realDir: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): { claudeConfigDir: string; encodedProjectId: string; memoryDir: string } {
  const claudeConfigDir = getClaudeConfigDir(homeDir, env);
  const resolvedId = encodeClaudeProjectId(resolvedDir);
  const resolvedMemoryDir = join(claudeConfigDir, 'projects', resolvedId, 'memory');

  if (realDir !== resolvedDir && !existsSync(resolvedMemoryDir)) {
    const realId = encodeClaudeProjectId(realDir);
    const realMemoryDir = join(claudeConfigDir, 'projects', realId, 'memory');
    if (existsSync(realMemoryDir)) {
      return { claudeConfigDir, encodedProjectId: realId, memoryDir: realMemoryDir };
    }
  }

  return { claudeConfigDir, encodedProjectId: resolvedId, memoryDir: resolvedMemoryDir };
}

function inspectClaudeMemories(
  resolvedDir: string,
  realDir: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): ProjectClaudeMemoriesSnapshot {
  const { encodedProjectId, memoryDir } = resolveClaudeMemoryLocation(resolvedDir, realDir, homeDir, env);

  if (!existsSync(memoryDir)) {
    return {
      memoryDir,
      encodedProjectId,
      indexExists: false,
      indexLineCount: 0,
      indexLineLimit: CLAUDE_MEMORY_INDEX_LINE_LIMIT,
      files: [],
    };
  }

  let memoryDirReal: string;
  try {
    memoryDirReal = realpathSync(memoryDir);
  } catch {
    return {
      memoryDir,
      encodedProjectId,
      indexExists: false,
      indexLineCount: 0,
      indexLineLimit: CLAUDE_MEMORY_INDEX_LINE_LIMIT,
      files: [],
    };
  }

  let entries;
  try {
    entries = readdirSync(memoryDir, { withFileTypes: true });
  } catch {
    return {
      memoryDir,
      encodedProjectId,
      indexExists: false,
      indexLineCount: 0,
      indexLineLimit: CLAUDE_MEMORY_INDEX_LINE_LIMIT,
      files: [],
    };
  }

  let indexExists = false;
  let indexLineCount = 0;
  const files: ProjectClaudeMemoryFile[] = [];

  for (const entry of entries) {
    if (!entry.name.endsWith('.md')) continue;
    const fullPath = join(memoryDir, entry.name);

    let lstat;
    try {
      lstat = lstatSync(fullPath);
    } catch {
      continue;
    }

    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      continue;
    }

    try {
      const realFile = realpathSync(fullPath);
      if (!isInsideRoot(memoryDirReal, realFile)) {
        continue;
      }
    } catch {
      continue;
    }

    let readResult: { content: string; truncated: boolean; sizeBytes: number };
    try {
      readResult = readUtf8WithLimit(fullPath);
    } catch {
      continue;
    }

    const isIndex = entry.name === 'MEMORY.md';
    if (isIndex) {
      indexExists = true;
      try {
        const fullIndexText = readResult.truncated ? readFileSync(fullPath, 'utf8') : readResult.content;
        indexLineCount = countTextLines(fullIndexText);
      } catch {
        indexLineCount = countTextLines(readResult.content);
      }
    }

    const frontmatter = parseMarkdownFrontmatter(readResult.content);
    const fmName = readYamlString(frontmatter?.name);
    const description = readYamlString(frontmatter?.description, true);
    const type = readYamlString(frontmatter?.type);
    const heading = extractFirstMarkdownHeading(readResult.content);
    const stem = basename(entry.name, '.md');
    const name = fmName || heading || stem;
    const title = heading || fmName || stem;

    files.push({
      filename: entry.name,
      name,
      title,
      ...(description ? { description } : {}),
      ...(type ? { type } : {}),
      content: readResult.content,
      updatedAt: lstat.mtimeMs,
      isIndex,
      ...(readResult.truncated ? { truncated: true } : {}),
    });
  }

  files.sort((a, b) => {
    if (a.isIndex !== b.isIndex) return a.isIndex ? -1 : 1;
    return a.filename.localeCompare(b.filename);
  });

  return {
    memoryDir,
    encodedProjectId,
    indexExists,
    indexLineCount,
    indexLineLimit: CLAUDE_MEMORY_INDEX_LINE_LIMIT,
    files,
  };
}

function validateMemoryFilename(filename: string, options: { allowIndex: boolean }): string {
  const trimmed = filename.trim();
  if (!SAFE_MEMORY_FILENAME_RE.test(trimmed)) {
    throw new ProjectConfigError(
      'path_violation',
      `Invalid memory filename "${filename}". Must be a simple .md filename without path separators.`,
    );
  }
  if (!options.allowIndex && trimmed.toUpperCase() === 'MEMORY.MD') {
    throw new ProjectConfigError('invalid_request', 'Cannot add or delete MEMORY.md directly');
  }
  return trimmed;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildMemoryContent(action: Extract<ProjectConfigMutateAction, { type: 'claudeMemoryAdd' }>): string {
  const hasFrontmatter = /^---\r?\n[\s\S]*?\r?\n---/.test(action.content);
  if (hasFrontmatter || (!action.name && !action.description && !action.memoryType)) {
    return action.content;
  }

  const frontmatter: Record<string, string> = {};
  if (action.name) frontmatter.name = action.name;
  if (action.description) frontmatter.description = action.description;
  if (action.memoryType) frontmatter.type = action.memoryType;

  const yamlBlock = stringifyYaml(frontmatter).trimEnd();
  const body = action.content.replace(/^\r?\n+/, '');
  return `---\n${yamlBlock}\n---\n\n${body}`;
}

function buildMemoryIndexEntry(
  filename: string,
  action: Extract<ProjectConfigMutateAction, { type: 'claudeMemoryAdd' }>,
): string {
  if (action.indexLine) {
    return action.indexLine.startsWith('- ') ? action.indexLine : `- ${action.indexLine}`;
  }
  const label = action.name || basename(filename, '.md');
  const desc = action.description?.trim();
  return desc ? `- [${label}](${filename}) — ${desc}` : `- [${label}](${filename})`;
}

function ensureSafeMemoryDir(claudeConfigDir: string, memoryDir: string): string {
  mkdirSync(claudeConfigDir, { recursive: true });
  const configReal = realpathSync(claudeConfigDir);
  assertSafeRootSubdir(configReal, memoryDir);
  mkdirSync(memoryDir, { recursive: true });
  const memoryReal = realpathSync(memoryDir);
  if (!isInsideRoot(configReal, memoryReal)) {
    throw new ProjectConfigError('symlink_not_allowed', 'Claude memory directory escapes config root');
  }
  return memoryReal;
}

function assertSafeMemoryFileTarget(memoryDirReal: string, filename: string): string {
  const targetPath = join(memoryDirReal, filename);
  if (!isInsideRoot(memoryDirReal, targetPath)) {
    throw new ProjectConfigError('path_violation', `Memory path escapes memory directory: ${filename}`);
  }
  if (existsSync(targetPath)) {
    const lst = lstatSync(targetPath);
    if (lst.isSymbolicLink()) {
      throw new ProjectConfigError('symlink_not_allowed', `Refusing to modify symbolic link memory file: ${filename}`);
    }
    if (!lst.isFile()) {
      throw new ProjectConfigError('path_violation', `Target memory path is not a regular file: ${filename}`);
    }
  }
  return targetPath;
}

function mutateClaudeMemoryAdd(
  resolvedDir: string,
  realDir: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  action: Extract<ProjectConfigMutateAction, { type: 'claudeMemoryAdd' }>,
): boolean {
  const filename = validateMemoryFilename(action.filename, { allowIndex: false });
  const { claudeConfigDir, memoryDir } = resolveClaudeMemoryLocation(resolvedDir, realDir, homeDir, env);
  const memoryDirReal = ensureSafeMemoryDir(claudeConfigDir, memoryDir);
  const targetPath = assertSafeMemoryFileTarget(memoryDirReal, filename);

  if (existsSync(targetPath)) {
    throw new ProjectConfigError('already_exists', `Memory file already exists: ${filename}`);
  }

  const indexPath = assertSafeMemoryFileTarget(memoryDirReal, 'MEMORY.md');
  const contentToWrite = buildMemoryContent(action);
  atomicWriteFile(targetPath, contentToWrite);

  const existingIndex = existsSync(indexPath) ? readFileSync(indexPath, 'utf8') : '';
  const linkPattern = new RegExp(`\\]\\((?:\\./)?${escapeRegExp(filename)}\\)`);
  if (!linkPattern.test(existingIndex)) {
    const entryLine = buildMemoryIndexEntry(filename, action);
    const nextIndex = existingIndex.length === 0
      ? `${entryLine}\n`
      : `${existingIndex.endsWith('\n') ? existingIndex : `${existingIndex}\n`}${entryLine}\n`;
    atomicWriteFile(indexPath, nextIndex);
  }

  return true;
}

function mutateClaudeMemoryUpdate(
  resolvedDir: string,
  realDir: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  action: Extract<ProjectConfigMutateAction, { type: 'claudeMemoryUpdate' }>,
): boolean {
  const filename = validateMemoryFilename(action.filename, { allowIndex: true });
  const { claudeConfigDir, memoryDir } = resolveClaudeMemoryLocation(resolvedDir, realDir, homeDir, env);

  if (filename !== 'MEMORY.md') {
    if (!existsSync(memoryDir)) {
      throw new ProjectConfigError('not_found', `Memory file does not exist: ${filename}`);
    }
  }

  const memoryDirReal = ensureSafeMemoryDir(claudeConfigDir, memoryDir);
  const targetPath = assertSafeMemoryFileTarget(memoryDirReal, filename);

  if (filename !== 'MEMORY.md' && !existsSync(targetPath)) {
    throw new ProjectConfigError('not_found', `Memory file does not exist: ${filename}`);
  }

  atomicWriteFile(targetPath, action.content);
  return true;
}

function mutateClaudeMemoryDelete(
  resolvedDir: string,
  realDir: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  action: Extract<ProjectConfigMutateAction, { type: 'claudeMemoryDelete' }>,
): boolean {
  const filename = validateMemoryFilename(action.filename, { allowIndex: false });
  const { claudeConfigDir, memoryDir } = resolveClaudeMemoryLocation(resolvedDir, realDir, homeDir, env);
  if (!existsSync(memoryDir)) {
    throw new ProjectConfigError('not_found', `Memory file does not exist: ${filename}`);
  }

  const memoryDirReal = ensureSafeMemoryDir(claudeConfigDir, memoryDir);
  const targetPath = assertSafeMemoryFileTarget(memoryDirReal, filename);

  if (!existsSync(targetPath)) {
    throw new ProjectConfigError('not_found', `Memory file does not exist: ${filename}`);
  }

  unlinkSync(targetPath);

  const indexPath = assertSafeMemoryFileTarget(memoryDirReal, 'MEMORY.md');
  if (existsSync(indexPath)) {
    const existingIndex = readFileSync(indexPath, 'utf8');
    const escaped = escapeRegExp(filename);
    const refLinePattern = new RegExp(`\\]\\((?:\\./)?${escaped}\\)`);
    const lines = existingIndex.replace(/\r\n/g, '\n').split('\n');
    const hadTrailingNewline = existingIndex.endsWith('\n');
    if (hadTrailingNewline && lines[lines.length - 1] === '') {
      lines.pop();
    }
    const filtered = lines.filter((line) => !refLinePattern.test(line));
    if (filtered.length !== lines.length) {
      const nextIndex = filtered.length === 0 ? '' : `${filtered.join('\n')}\n`;
      atomicWriteFile(indexPath, nextIndex);
    }
  }

  return true;
}

// ─── 2. Instruction & Rule Files ──────────────────────────────

function inspectSingleInstructionFile(
  projectRootReal: string,
  relativePath: string,
  agents: ProjectAgent[],
): ProjectInstructionFile {
  const fullPath = join(projectRootReal, ...relativePath.split('/'));

  let lstat;
  try {
    lstat = lstatSync(fullPath);
  } catch {
    return {
      relativePath,
      exists: false,
      agents: [...agents],
    };
  }

  if (lstat.isSymbolicLink()) {
    let symlinkTo: string | undefined;
    try {
      symlinkTo = readlinkSync(fullPath);
    } catch {
      symlinkTo = '';
    }
    let updatedAt = lstat.mtimeMs;
    try {
      updatedAt = statSync(fullPath).mtimeMs;
    } catch {
      // Dangling symlink — keep lstat mtime
    }
    return {
      relativePath,
      exists: true,
      symlinkTo,
      agents: [...agents],
      updatedAt,
    };
  }

  if (!lstat.isFile()) {
    return {
      relativePath,
      exists: false,
      agents: [...agents],
    };
  }

  // If an ancestor directory is a symlink (e.g. .claude/rules -> elsewhere), do not read content
  const ancestorLink = hasSymlinkedAncestor(projectRootReal, fullPath);
  if (ancestorLink !== undefined) {
    let resolvedTarget: string | undefined;
    try {
      resolvedTarget = realpathSync(fullPath);
    } catch {
      resolvedTarget = ancestorLink;
    }
    return {
      relativePath,
      exists: true,
      symlinkTo: resolvedTarget,
      agents: [...agents],
      updatedAt: lstat.mtimeMs,
    };
  }

  try {
    const { content, truncated, sizeBytes } = readUtf8WithLimit(fullPath);
    return {
      relativePath,
      exists: true,
      agents: [...agents],
      content,
      ...(truncated ? { truncated: true } : {}),
      sizeBytes,
      updatedAt: lstat.mtimeMs,
    };
  } catch {
    return {
      relativePath,
      exists: true,
      agents: [...agents],
      updatedAt: lstat.mtimeMs,
    };
  }
}

function inspectRuleDirectory(
  projectRootReal: string,
  ruleDirRel: string,
  agents: ProjectAgent[],
): ProjectInstructionFile[] {
  const ruleDirAbs = join(projectRootReal, ...ruleDirRel.split('/'));
  if (!existsSync(ruleDirAbs)) return [];

  // Check if ruleDirAbs or its parent is a symlink escaping the project root
  try {
    const resolvedDir = realpathSync(ruleDirAbs);
    if (!isInsideRoot(projectRootReal, resolvedDir)) {
      return [];
    }
  } catch {
    return [];
  }

  const foundPaths: string[] = [];

  function walk(currentAbs: string, currentRel: string, depth: number): void {
    if (depth > 5) return;
    let entries;
    try {
      entries = readdirSync(currentAbs, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const childAbs = join(currentAbs, entry.name);
      const childRel = `${currentRel}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        if (entry.name.endsWith('.md')) {
          foundPaths.push(childRel);
        }
        continue;
      }
      if (entry.isDirectory()) {
        walk(childAbs, childRel, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        foundPaths.push(childRel);
      }
    }
  }

  walk(ruleDirAbs, ruleDirRel, 0);
  foundPaths.sort((a, b) => a.localeCompare(b));

  return foundPaths.map((relPath) => inspectSingleInstructionFile(projectRootReal, relPath, agents));
}

function inspectInstructionFiles(projectRootReal: string): ProjectInstructionFile[] {
  const items: ProjectInstructionFile[] = [];

  for (const spec of ROOT_INSTRUCTION_SPECS) {
    items.push(inspectSingleInstructionFile(projectRootReal, spec.relativePath, spec.agents));
  }

  for (const ruleSpec of RULE_DIR_SPECS) {
    items.push(...inspectRuleDirectory(projectRootReal, ruleSpec.dir, ruleSpec.agents));
  }

  return items;
}

function validateAllowedInstructionPath(rawPath: string): string {
  const normalized = validateRelativePosixPath(rawPath);

  if (ALLOWED_ROOT_INSTRUCTIONS.has(normalized)) {
    return normalized;
  }

  for (const ruleSpec of RULE_DIR_SPECS) {
    const prefix = `${ruleSpec.dir}/`;
    if (normalized.startsWith(prefix)) {
      const subPath = normalized.slice(prefix.length);
      const segments = subPath.split('/');
      if (
        segments.length >= 1 &&
        segments.every((seg) => SAFE_SEGMENT_RE.test(seg)) &&
        segments[segments.length - 1].endsWith('.md')
      ) {
        return normalized;
      }
      break;
    }
  }

  throw new ProjectConfigError(
    'path_violation',
    `Instruction path is not in allowed whitelist: ${rawPath}`,
  );
}

function mutateInstructionSave(
  projectRootReal: string,
  action: Extract<ProjectConfigMutateAction, { type: 'instructionSave' }>,
): boolean {
  const allowedRelPath = validateAllowedInstructionPath(action.relativePath);
  const targetPath = assertSafeProjectWriteTarget(projectRootReal, allowedRelPath);

  const parentDir = dirname(targetPath);
  mkdirSync(parentDir, { recursive: true });
  const parentReal = realpathSync(parentDir);
  if (!isInsideRoot(projectRootReal, parentReal)) {
    throw new ProjectConfigError('symlink_not_allowed', `Resolved parent escapes project root: ${allowedRelPath}`);
  }

  // Re-check target after mkdir in case of race or symlink
  if (existsSync(targetPath) && lstatSync(targetPath).isSymbolicLink()) {
    throw new ProjectConfigError('symlink_not_allowed', `Refusing to write through symbolic link: ${allowedRelPath}`);
  }

  atomicWriteFile(targetPath, action.content);
  return true;
}

// ─── 3. Trust States (Claude / Codex / Gemini) ────────────────

function parseTomlProjectHeaderPath(line: string): string | null {
  const trimmed = line.trim();
  const doubleQuoted = trimmed.match(/^\[projects\."((?:\\.|[^"\\])*)"\]\s*(?:#.*)?$/);
  if (doubleQuoted) {
    return doubleQuoted[1].replace(/\\(["\\])/g, '$1');
  }
  const singleQuoted = trimmed.match(/^\[projects\.'([^']*)'\]\s*(?:#.*)?$/);
  if (singleQuoted) {
    return singleQuoted[1];
  }
  return null;
}

function escapeTomlBasicString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

interface TomlSectionSpan {
  headerLineIndex: number;
  endLineIndex: number; // exclusive
  projectPath: string;
}

function findCodexProjectSection(lines: string[], targetPaths: string[]): TomlSectionSpan | null {
  const targetSet = new Set(targetPaths);
  const sections: TomlSectionSpan[] = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed.startsWith('[')) continue;

    if (sections.length > 0 && sections[sections.length - 1].endLineIndex === -1) {
      sections[sections.length - 1].endLineIndex = i;
    }

    const parsedPath = parseTomlProjectHeaderPath(trimmed);
    if (parsedPath !== null) {
      sections.push({
        headerLineIndex: i,
        endLineIndex: -1,
        projectPath: parsedPath,
      });
    }
  }

  if (sections.length > 0 && sections[sections.length - 1].endLineIndex === -1) {
    sections[sections.length - 1].endLineIndex = lines.length;
  }

  // Prefer exact match in order of targetPaths
  for (const candidate of targetPaths) {
    const match = sections.find((s) => s.projectPath === candidate);
    if (match) return match;
  }

  return sections.find((s) => targetSet.has(s.projectPath)) ?? null;
}

function readCodexTrustLevelFromLines(
  lines: string[],
  span: TomlSectionSpan,
): string | undefined {
  for (let i = span.headerLineIndex + 1; i < span.endLineIndex; i++) {
    const match = lines[i].match(/^\s*trust_level\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/);
    if (match) {
      return match[1] ?? match[2];
    }
  }
  return undefined;
}

function updateCodexConfigTomlTrust(
  existingContent: string,
  targetPaths: string[],
  defaultPath: string,
  trustLevel: 'trusted' | 'untrusted',
): string {
  const eol = existingContent.includes('\r\n') ? '\r\n' : '\n';
  if (!existingContent.trim()) {
    return `[projects."${escapeTomlBasicString(defaultPath)}"]${eol}trust_level = "${trustLevel}"${eol}`;
  }

  const hadTrailingNewline = existingContent.endsWith('\n');
  const lines = existingContent.split(/\r?\n/);
  if (hadTrailingNewline && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const span = findCodexProjectSection(lines, targetPaths);
  if (span) {
    let replaced = false;
    for (let i = span.headerLineIndex + 1; i < span.endLineIndex; i++) {
      const match = lines[i].match(/^(\s*trust_level\s*=\s*)(?:"[^"]*"|'[^']*')(\s*(?:#.*)?)$/);
      if (match) {
        lines[i] = `${match[1]}"${trustLevel}"${match[2]}`;
        replaced = true;
        break;
      }
    }
    if (!replaced) {
      lines.splice(span.headerLineIndex + 1, 0, `trust_level = "${trustLevel}"`);
    }
    return `${lines.join(eol)}${eol}`;
  }

  // Append a new section preserving existing content verbatim
  if (lines.length > 0 && lines[lines.length - 1].trim() !== '') {
    lines.push('');
  }
  lines.push(`[projects."${escapeTomlBasicString(defaultPath)}"]`);
  lines.push(`trust_level = "${trustLevel}"`);
  return `${lines.join(eol)}${eol}`;
}

function inspectClaudeTrust(
  resolvedDir: string,
  realDir: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): ProjectTrustState {
  const sourcePath = getClaudeJsonPath(homeDir, env);
  const data = readJsonRecordSafe(sourcePath);
  const projects = data && typeof data.projects === 'object' && data.projects !== null && !Array.isArray(data.projects)
    ? (data.projects as Record<string, unknown>)
    : null;

  const candidates = resolvedDir === realDir ? [resolvedDir] : [resolvedDir, realDir];
  for (const candidate of candidates) {
    const entry = projects?.[candidate];
    if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
      const val = (entry as Record<string, unknown>).hasTrustDialogAccepted;
      if (val === true) {
        return {
          agent: 'claude',
          status: 'trusted',
          trusted: true,
          sourcePath,
          rawValue: true,
          matchedPath: candidate,
        };
      }
      if (val === false) {
        return {
          agent: 'claude',
          status: 'untrusted',
          trusted: false,
          sourcePath,
          rawValue: false,
          matchedPath: candidate,
        };
      }
    }
  }

  return {
    agent: 'claude',
    status: 'unset',
    trusted: false,
    sourcePath,
  };
}

function inspectCodexTrust(
  resolvedDir: string,
  realDir: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): ProjectTrustState {
  const sourcePath = join(getCodexHomeDir(homeDir, env), 'config.toml');
  let content = '';
  try {
    content = readFileSync(sourcePath, 'utf8');
  } catch {
    return {
      agent: 'codex',
      status: 'unset',
      trusted: false,
      sourcePath,
    };
  }

  const lines = content.split(/\r?\n/);
  const candidates = resolvedDir === realDir ? [resolvedDir] : [resolvedDir, realDir];
  const span = findCodexProjectSection(lines, candidates);
  if (span) {
    const level = readCodexTrustLevelFromLines(lines, span);
    if (level === 'trusted') {
      return {
        agent: 'codex',
        status: 'trusted',
        trusted: true,
        sourcePath,
        rawValue: level,
        matchedPath: span.projectPath,
      };
    }
    if (level === 'untrusted') {
      return {
        agent: 'codex',
        status: 'untrusted',
        trusted: false,
        sourcePath,
        rawValue: level,
        matchedPath: span.projectPath,
      };
    }
    if (level !== undefined) {
      return {
        agent: 'codex',
        status: 'unset',
        trusted: false,
        sourcePath,
        rawValue: level,
        matchedPath: span.projectPath,
      };
    }
  }

  return {
    agent: 'codex',
    status: 'unset',
    trusted: false,
    sourcePath,
  };
}

function inspectGeminiTrust(
  resolvedDir: string,
  realDir: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): ProjectTrustState {
  const sourcePath = getGeminiTrustedFoldersPath(homeDir, env);
  const data = readJsonRecordSafe(sourcePath);
  if (!data) {
    return {
      agent: 'gemini',
      status: 'unset',
      trusted: false,
      sourcePath,
    };
  }

  const candidates = resolvedDir === realDir ? [resolvedDir] : [resolvedDir, realDir];
  for (const candidate of candidates) {
    const val = data[candidate];
    if (val === 'TRUST_FOLDER' || val === 'TRUST_PARENT' || val === true) {
      return {
        agent: 'gemini',
        status: 'trusted',
        trusted: true,
        sourcePath,
        rawValue: val,
        matchedPath: candidate,
      };
    }
    if (val === 'DO_NOT_TRUST' || val === false) {
      return {
        agent: 'gemini',
        status: 'untrusted',
        trusted: false,
        sourcePath,
        rawValue: val,
        matchedPath: candidate,
      };
    }
  }

  // Check ancestor directories for TRUST_PARENT inheritance
  let current = dirname(resolvedDir);
  let prev = resolvedDir;
  while (current !== prev) {
    const val = data[current];
    if (val === 'TRUST_PARENT') {
      return {
        agent: 'gemini',
        status: 'trusted',
        trusted: true,
        sourcePath,
        rawValue: val,
        matchedPath: current,
      };
    }
    prev = current;
    current = dirname(current);
  }

  return {
    agent: 'gemini',
    status: 'unset',
    trusted: false,
    sourcePath,
  };
}

function inspectTrustStates(
  resolvedDir: string,
  realDir: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): ProjectTrustState[] {
  return [
    inspectClaudeTrust(resolvedDir, realDir, homeDir, env),
    inspectCodexTrust(resolvedDir, realDir, homeDir, env),
    inspectGeminiTrust(resolvedDir, realDir, homeDir, env),
  ];
}

function resolveUserConfigWritePath(configPath: string): string {
  if (existsSync(configPath)) {
    try {
      const lst = lstatSync(configPath);
      if (lst.isSymbolicLink()) {
        return realpathSync(configPath);
      }
    } catch {
      // Fall through to original path
    }
  }
  return configPath;
}

function mutateTrustSet(
  resolvedDir: string,
  realDir: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  agent: ProjectTrustAgent,
  trusted: boolean,
): boolean {
  const candidates = resolvedDir === realDir ? [resolvedDir] : [resolvedDir, realDir];

  if (agent === 'claude') {
    const sourcePath = resolveUserConfigWritePath(getClaudeJsonPath(homeDir, env));
    const existing = readJsonRecordSafe(sourcePath) ?? {};
    const existingProjects =
      typeof existing.projects === 'object' && existing.projects !== null && !Array.isArray(existing.projects)
        ? { ...(existing.projects as Record<string, unknown>) }
        : {};

    const targetKey = candidates.find((c) => Object.prototype.hasOwnProperty.call(existingProjects, c)) ?? resolvedDir;
    const prevEntry = existingProjects[targetKey];
    const nextEntry =
      typeof prevEntry === 'object' && prevEntry !== null && !Array.isArray(prevEntry)
        ? { ...(prevEntry as Record<string, unknown>), hasTrustDialogAccepted: trusted }
        : { hasTrustDialogAccepted: trusted };

    existingProjects[targetKey] = nextEntry;
    const nextDoc = { ...existing, projects: existingProjects };
    atomicWriteFile(sourcePath, `${JSON.stringify(nextDoc, null, 2)}\n`);
    return true;
  }

  if (agent === 'codex') {
    const sourcePath = resolveUserConfigWritePath(join(getCodexHomeDir(homeDir, env), 'config.toml'));
    let existing = '';
    try {
      existing = readFileSync(sourcePath, 'utf8');
    } catch {
      existing = '';
    }
    const nextToml = updateCodexConfigTomlTrust(
      existing,
      candidates,
      resolvedDir,
      trusted ? 'trusted' : 'untrusted',
    );
    atomicWriteFile(sourcePath, nextToml);
    return true;
  }

  // Gemini
  const sourcePath = resolveUserConfigWritePath(getGeminiTrustedFoldersPath(homeDir, env));
  const existing = readJsonRecordSafe(sourcePath) ?? {};
  const targetKey = candidates.find((c) => Object.prototype.hasOwnProperty.call(existing, c)) ?? resolvedDir;
  const nextDoc = {
    ...existing,
    [targetKey]: trusted ? 'TRUST_FOLDER' : 'DO_NOT_TRUST',
  };
  atomicWriteFile(sourcePath, `${JSON.stringify(nextDoc, null, 2)}\n`);
  return true;
}

// ─── 4. Permission Rules ──────────────────────────────────────

function inspectPermissionRules(projectRootReal: string): ProjectPermissionRule[] {
  const rules: ProjectPermissionRule[] = [];
  const decisions: ProjectPermissionDecision[] = ['allow', 'deny', 'ask'];

  for (const spec of PERMISSION_FILE_SPECS) {
    const fullPath = join(projectRootReal, ...spec.sourceFile.split('/'));
    if (!existsSync(fullPath)) continue;

    // Ensure settings file does not escape project root via symlink
    try {
      const realFile = realpathSync(fullPath);
      if (!isInsideRoot(projectRootReal, realFile)) continue;
    } catch {
      continue;
    }

    const doc = readJsonRecordSafe(fullPath);
    const permissions =
      doc && typeof doc.permissions === 'object' && doc.permissions !== null && !Array.isArray(doc.permissions)
        ? (doc.permissions as Record<string, unknown>)
        : null;
    if (!permissions) continue;

    for (const decision of decisions) {
      const list = permissions[decision];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (typeof item === 'string' && item.length > 0) {
          rules.push({
            agent: spec.agent,
            sourceFile: spec.sourceFile,
            decision,
            rule: item,
            editable: spec.editable,
          });
        }
      }
    }
  }

  return rules;
}

function mutatePermissionRuleRemove(
  projectRootReal: string,
  action: Extract<ProjectConfigMutateAction, { type: 'permissionRuleRemove' }>,
): boolean {
  if (!ALLOWED_EDITABLE_PERMISSION_FILES.has(action.sourceFile)) {
    throw new ProjectConfigError('path_violation', `Permission file is not editable: ${action.sourceFile}`);
  }

  const targetPath = assertSafeProjectWriteTarget(projectRootReal, action.sourceFile);
  if (!existsSync(targetPath)) {
    throw new ProjectConfigError('not_found', `Settings file does not exist: ${action.sourceFile}`);
  }

  const doc = readJsonRecordSafe(targetPath);
  if (!doc) {
    throw new ProjectConfigError('io_error', `Failed to parse JSON settings file: ${action.sourceFile}`);
  }

  const permissions =
    typeof doc.permissions === 'object' && doc.permissions !== null && !Array.isArray(doc.permissions)
      ? { ...(doc.permissions as Record<string, unknown>) }
      : null;

  if (!permissions || !Array.isArray(permissions[action.decision])) {
    return false;
  }

  const currentList = permissions[action.decision] as unknown[];
  const nextList = currentList.filter((item) => item !== action.rule);
  if (nextList.length === currentList.length) {
    return false;
  }

  permissions[action.decision] = nextList;
  const nextDoc = { ...doc, permissions };
  atomicWriteFile(targetPath, `${JSON.stringify(nextDoc, null, 2)}\n`);
  return true;
}

// ─── 5. Repo MCP Configs (Read-Only Summary) ──────────────────

function inferMcpTransport(entry: Record<string, unknown>): ProjectRepoMcpTransport {
  const rawType = typeof entry.type === 'string'
    ? entry.type.trim().toLowerCase()
    : typeof entry.transport === 'string'
      ? entry.transport.trim().toLowerCase()
      : '';

  if (rawType === 'stdio') return 'stdio';
  if (rawType === 'sse') return 'sse';
  if (rawType === 'http') return 'http';
  if (rawType === 'streamable-http' || rawType === 'streamablehttp') return 'streamable-http';

  if (typeof entry.command === 'string' && entry.command.trim()) {
    return 'stdio';
  }
  if (typeof entry.httpUrl === 'string' && entry.httpUrl.trim()) {
    return 'http';
  }
  const url = typeof entry.url === 'string'
    ? entry.url.trim()
    : typeof entry.serverUrl === 'string'
      ? entry.serverUrl.trim()
      : '';
  if (url) {
    return url.toLowerCase().includes('/sse') ? 'sse' : 'http';
  }
  return 'unknown';
}

function summarizeJsonMcpServers(doc: Record<string, unknown> | null): ProjectRepoMcpServerSummary[] | null {
  if (!doc) return null;
  const rawServers = doc.mcpServers;
  if (typeof rawServers !== 'object' || rawServers === null || Array.isArray(rawServers)) {
    return null;
  }

  const summaries: ProjectRepoMcpServerSummary[] = [];
  for (const [name, rawEntry] of Object.entries(rawServers as Record<string, unknown>)) {
    if (!name.trim()) continue;
    const entry = typeof rawEntry === 'object' && rawEntry !== null && !Array.isArray(rawEntry)
      ? (rawEntry as Record<string, unknown>)
      : {};
    const transport = inferMcpTransport(entry);
    const command = typeof entry.command === 'string' && entry.command.trim() ? entry.command.trim() : undefined;
    const url = typeof entry.url === 'string' && entry.url.trim()
      ? entry.url.trim()
      : typeof entry.httpUrl === 'string' && entry.httpUrl.trim()
        ? entry.httpUrl.trim()
        : typeof entry.serverUrl === 'string' && entry.serverUrl.trim()
          ? entry.serverUrl.trim()
          : undefined;
    const disabled = entry.disabled === true || entry.enabled === false ? true : undefined;

    summaries.push({
      name,
      transport,
      ...(command ? { command } : {}),
      ...(url ? { url } : {}),
      ...(disabled ? { disabled } : {}),
    });
  }

  summaries.sort((a, b) => a.name.localeCompare(b.name));
  return summaries;
}

function parseCodexTomlMcpServers(content: string): ProjectRepoMcpServerSummary[] {
  const lines = content.split(/\r?\n/);
  const servers = new Map<string, Record<string, unknown>>();
  let currentName: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (trimmed.startsWith('[')) {
      currentName = null;
      // Match [mcp_servers.foo], [mcp_servers."foo"], [mcp_servers.'foo'], or [mcpServers.*]
      // Ignore nested subtables like [mcp_servers.foo.env] or [mcp_servers.foo.headers]
      const quotedDouble = trimmed.match(/^\[(?:mcp_servers|mcpServers)\."((?:\\.|[^"\\])+)"\]\s*(?:#.*)?$/);
      const quotedSingle = trimmed.match(/^\[(?:mcp_servers|mcpServers)\.'([^']+)'\]\s*(?:#.*)?$/);
      const bare = trimmed.match(/^\[(?:mcp_servers|mcpServers)\.([A-Za-z0-9_-]+)\]\s*(?:#.*)?$/);
      const matchedName = quotedDouble?.[1]?.replace(/\\(["\\])/g, '$1') ?? quotedSingle?.[1] ?? bare?.[1] ?? null;
      if (matchedName) {
        currentName = matchedName;
        if (!servers.has(matchedName)) {
          servers.set(matchedName, {});
        }
      }
      continue;
    }

    if (!currentName) continue;
    const entry = servers.get(currentName)!;

    const strMatch = trimmed.match(/^([A-Za-z0-9_-]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|'([^']*)')\s*(?:#.*)?$/);
    if (strMatch) {
      const key = strMatch[1];
      const value = strMatch[2] !== undefined ? strMatch[2].replace(/\\(["\\])/g, '$1') : strMatch[3];
      if (key === 'command' || key === 'url' || key === 'type' || key === 'transport' || key === 'httpUrl' || key === 'serverUrl') {
        entry[key] = value;
      }
      continue;
    }

    const boolMatch = trimmed.match(/^([A-Za-z0-9_-]+)\s*=\s*(true|false)\s*(?:#.*)?$/);
    if (boolMatch) {
      const key = boolMatch[1];
      if (key === 'enabled' || key === 'disabled') {
        entry[key] = boolMatch[2] === 'true';
      }
    }
  }

  const summaries: ProjectRepoMcpServerSummary[] = [];
  for (const [name, entry] of servers.entries()) {
    const transport = inferMcpTransport(entry);
    const command = typeof entry.command === 'string' && entry.command.trim() ? entry.command.trim() : undefined;
    const url = typeof entry.url === 'string' && entry.url.trim() ? entry.url.trim() : undefined;
    const disabled = entry.disabled === true || entry.enabled === false ? true : undefined;
    summaries.push({
      name,
      transport,
      ...(command ? { command } : {}),
      ...(url ? { url } : {}),
      ...(disabled ? { disabled } : {}),
    });
  }

  summaries.sort((a, b) => a.name.localeCompare(b.name));
  return summaries;
}

function inspectRepoMcpConfigs(projectRootReal: string): ProjectRepoMcpConfig[] {
  const configs: ProjectRepoMcpConfig[] = [];

  const inspectJsonMcp = (spec: { relativePath: string; agents: ProjectAgent[]; includeWhenEmpty: boolean }) => {
    const fullPath = join(projectRootReal, ...spec.relativePath.split('/'));
    if (!existsSync(fullPath)) return;
    try {
      const realFile = realpathSync(fullPath);
      if (!isInsideRoot(projectRootReal, realFile)) return;
    } catch {
      return;
    }
    const doc = readJsonRecordSafe(fullPath);
    const servers = summarizeJsonMcpServers(doc);
    if (servers !== null && (servers.length > 0 || spec.includeWhenEmpty)) {
      configs.push({
        relativePath: spec.relativePath,
        agents: [...spec.agents],
        servers,
      });
    } else if (spec.includeWhenEmpty && doc !== null) {
      configs.push({
        relativePath: spec.relativePath,
        agents: [...spec.agents],
        servers: [],
      });
    }
  };

  inspectJsonMcp({ relativePath: '.mcp.json', agents: ['claude'], includeWhenEmpty: true });

  const codexTomlRel = '.codex/config.toml';
  const codexTomlPath = join(projectRootReal, '.codex', 'config.toml');
  if (existsSync(codexTomlPath)) {
    try {
      const realFile = realpathSync(codexTomlPath);
      if (isInsideRoot(projectRootReal, realFile)) {
        const content = readFileSync(codexTomlPath, 'utf8');
        const servers = parseCodexTomlMcpServers(content);
        if (servers.length > 0) {
          configs.push({
            relativePath: codexTomlRel,
            agents: ['codex'],
            servers,
          });
        }
      }
    } catch {
      // Ignore unreadable file
    }
  }

  inspectJsonMcp({ relativePath: '.qoder/settings.json', agents: ['qoder'], includeWhenEmpty: false });
  inspectJsonMcp({ relativePath: '.gemini/settings.json', agents: ['gemini'], includeWhenEmpty: false });

  return configs;
}

// ─── 6. Repo-Level Skills (Aligned with acpCommandMetadata) ───

function inspectRepoSkills(projectRootReal: string): ProjectSkillSummary[] {
  const byCanonicalPath = new Map<string, ProjectSkillSummary>();

  for (const spec of SKILL_DIR_SPECS) {
    const rootAbs = join(projectRootReal, ...spec.sourceDir.split('/'));
    if (!existsSync(rootAbs)) continue;

    let entries;
    try {
      entries = readdirSync(rootAbs, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skillPath = join(rootAbs, entry.name, 'SKILL.md');
      let content: string;
      try {
        content = readFileSync(skillPath, 'utf8');
      } catch {
        continue;
      }

      let canonicalSkillPath: string;
      try {
        canonicalSkillPath = realpathSync(skillPath);
      } catch {
        canonicalSkillPath = resolve(skillPath);
      }

      const existing = byCanonicalPath.get(canonicalSkillPath);
      if (existing) {
        for (const agent of spec.agents) {
          if (!existing.agents.includes(agent)) {
            existing.agents.push(agent);
          }
        }
        existing.agents = sortProjectAgents(existing.agents);
        continue;
      }

      const frontmatter = parseMarkdownFrontmatter(content);
      const name = readYamlString(frontmatter?.name) || entry.name;
      const description = readYamlString(frontmatter?.description, true);
      const relativePath = `${spec.sourceDir}/${entry.name}/SKILL.md`;

      byCanonicalPath.set(canonicalSkillPath, {
        name,
        ...(description ? { description } : {}),
        relativePath,
        sourceDir: spec.sourceDir,
        agents: [...spec.agents],
      });
    }
  }

  return Array.from(byCanonicalPath.values()).sort((a, b) => {
    const nameCmp = a.name.localeCompare(b.name);
    if (nameCmp !== 0) return nameCmp;
    return a.relativePath.localeCompare(b.relativePath);
  });
}

// ─── Public Entry Points ──────────────────────────────────────

export function inspectProjectConfig(
  directory: string,
  options: ProjectConfigHostOptions = {},
): ProjectConfigInspectResponse {
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const { resolvedDir, realDir } = resolveProjectDirectory(directory);
  const repoRoot = findGitRoot(realDir);

  return {
    directory: resolvedDir,
    ...(repoRoot ? { repoRoot } : {}),
    inspectedAt: Date.now(),
    claudeMemories: inspectClaudeMemories(resolvedDir, realDir, homeDir, env),
    instructionFiles: inspectInstructionFiles(realDir),
    trustStates: inspectTrustStates(resolvedDir, realDir, homeDir, env),
    permissionRules: inspectPermissionRules(realDir),
    repoMcpConfigs: inspectRepoMcpConfigs(realDir),
    skills: inspectRepoSkills(realDir),
  };
}

export function mutateProjectConfig(
  directory: string,
  action: ProjectConfigMutateAction,
  options: ProjectConfigHostOptions = {},
): ProjectConfigMutateResponse {
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;

  try {
    const { resolvedDir, realDir } = resolveProjectDirectory(directory);
    let changed = false;

    switch (action.type) {
      case 'claudeMemoryAdd':
        changed = mutateClaudeMemoryAdd(resolvedDir, realDir, homeDir, env, action);
        break;
      case 'claudeMemoryUpdate':
        changed = mutateClaudeMemoryUpdate(resolvedDir, realDir, homeDir, env, action);
        break;
      case 'claudeMemoryDelete':
        changed = mutateClaudeMemoryDelete(resolvedDir, realDir, homeDir, env, action);
        break;
      case 'instructionSave':
        changed = mutateInstructionSave(realDir, action);
        break;
      case 'trustSet':
        changed = mutateTrustSet(resolvedDir, realDir, homeDir, env, action.agent, action.trusted);
        break;
      case 'permissionRuleRemove':
        changed = mutatePermissionRuleRemove(realDir, action);
        break;
    }

    const snapshot = inspectProjectConfig(directory, options);
    return { ok: true, changed, snapshot };
  } catch (error) {
    if (error instanceof ProjectConfigError) {
      return { ok: false, code: error.code, error: error.message };
    }
    return {
      ok: false,
      code: 'io_error',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
