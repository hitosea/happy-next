import {
    isModelListingAgent,
    normalizeProjectPath,
    PROJECT_DISPLAY_NAME_MAX_LENGTH,
    normalizeProjectSettingsKey,
    parseProjectSettingsKey,
    type ProjectAgent,
    type ProjectConfigInspectResponse,
    type ProjectEnvVar,
    type ProjectInstructionFile,
    type ProjectManagedSettings,
    type ProjectManagedSettingsMap,
    type ProjectMcpOverride,
    type ProjectTrustState,
} from 'happy-wire';

export type ProjectSettingsModuleId =
    | 'memory'
    | 'instructions'
    | 'permissions'
    | 'skills'
    | 'defaults'
    | 'mcp'
    | 'env';

const PROJECT_SETTINGS_MODULE_IDS: ReadonlySet<string> = new Set<ProjectSettingsModuleId>([
    'memory',
    'instructions',
    'permissions',
    'skills',
    'defaults',
    'mcp',
    'env',
]);

export function isProjectSettingsModuleId(
    value: string | null | undefined,
): value is ProjectSettingsModuleId {
    return typeof value === 'string' && PROJECT_SETTINGS_MODULE_IDS.has(value);
}

export function isNativeProjectSettingsModule(id: ProjectSettingsModuleId): boolean {
    return id === 'memory' || id === 'instructions' || id === 'permissions' || id === 'skills';
}

/**
 * Resolves a URL `tab` query param into a direct module target.
 * Returns `null` when no specific module was requested (lands on the Overview Hub).
 */
export function resolveInitialProjectSettingsModule(
    rawTab: string | null | undefined,
): ProjectSettingsModuleId | null {
    const trimmed = rawTab?.trim();
    return isProjectSettingsModuleId(trimmed) ? trimmed : null;
}

export const BUILTIN_MCP_DOOTASK_KEY = 'builtin:dootask' as const;
export const BUILTIN_MCP_GITHUB_KEY = 'builtin:github' as const;

/**
 * Builds the Expo Router href for the Project Settings screen.
 * Example: `/project/settings?machineId=m1&path=%2FUsers%2Fme%2Fapp&tab=memory`
 */
export function buildProjectSettingsHref(
    machineId: string,
    path: string,
    tab?: ProjectSettingsModuleId,
): string {
    const cleanMachineId = machineId.trim();
    const cleanPath = normalizeProjectPath(path);
    const params = new URLSearchParams();
    params.set('machineId', cleanMachineId);
    params.set('path', cleanPath);
    if (tab) {
        params.set('tab', tab);
    }
    return `/project/settings?${params.toString()}`;
}

/**
 * Builds the Expo Router href for a dedicated Project Settings module sub-page.
 * Example: `/project/memory?machineId=m1&path=%2FUsers%2Fme%2Fapp`
 */
export function buildProjectSettingsModuleHref(
    moduleId: ProjectSettingsModuleId,
    machineId: string,
    path: string,
): string {
    const cleanMachineId = machineId.trim();
    const cleanPath = normalizeProjectPath(path);
    const params = new URLSearchParams();
    params.set('machineId', cleanMachineId);
    params.set('path', cleanPath);
    return `/project/${moduleId}?${params.toString()}`;
}

/**
 * Extracts a short display name (directory basename) from a normalized or raw project path.
 */
export function extractProjectName(rawPath: string): string {
    const normalized = normalizeProjectPath(rawPath);
    if (!normalized) return '';
    if (normalized === '/' || normalized === '//' || /^[A-Za-z]:\/$/.test(normalized)) {
        return normalized;
    }
    const parts = normalized.split('/').filter(Boolean);
    return parts[parts.length - 1] ?? normalized;
}

/**
 * Cleans a user-entered project display name: trims it and caps it at
 * `PROJECT_DISPLAY_NAME_MAX_LENGTH` characters. Returns `undefined` — meaning "use the directory
 * name" — when it is empty or, given the project's path, the same as its directory name.
 */
export function sanitizeProjectDisplayName(
    raw: string | null | undefined,
    path?: string | null,
): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = Array.from(raw.trim()).slice(0, PROJECT_DISPLAY_NAME_MAX_LENGTH).join('').trim();
    if (!trimmed) return undefined;
    if (path && trimmed === extractProjectName(path)) return undefined;
    return trimmed;
}

/**
 * Finds the stored `ProjectManagedSettings` for `(machineId, path)`, checking the canonical
 * normalized key first and falling back to any equivalent unnormalized key.
 */
export function getProjectManagedSettings(
    map: ProjectManagedSettingsMap | null | undefined,
    machineId: string,
    path: string,
): ProjectManagedSettings | undefined {
    if (!map) return undefined;
    const cleanMachineId = machineId.trim();
    const normalizedPath = normalizeProjectPath(path);
    if (!cleanMachineId || !normalizedPath) return undefined;

    const canonicalKey = normalizeProjectSettingsKey(cleanMachineId, normalizedPath);
    if (Object.prototype.hasOwnProperty.call(map, canonicalKey)) {
        return map[canonicalKey];
    }

    for (const [key, value] of Object.entries(map)) {
        const parsed = parseProjectSettingsKey(key);
        if (parsed && parsed.machineId === cleanMachineId && parsed.path === normalizedPath) {
            return value;
        }
    }
    return undefined;
}

/**
 * Returns true if the settings entry carries no meaningful overrides.
 */
export function isProjectManagedSettingsEmpty(
    value: ProjectManagedSettings | null | undefined,
): boolean {
    if (!value) return true;
    if (value.displayName?.trim()) return false;
    if (value.defaultAgent) return false;
    if (value.defaultModelMode?.trim()) return false;
    if (value.defaultPermissionMode) return false;
    if (value.mcpOverrides) {
        const hasNonInherit = Object.values(value.mcpOverrides).some((override) => override !== 'inherit');
        if (hasNonInherit) return false;
    }
    if (value.envVars && value.envVars.some((entry) => entry.key.trim().length > 0)) {
        return false;
    }
    return true;
}

/**
 * Returns true if the settings entry overrides how sessions start (agent, model, permissions, MCP,
 * env vars) — anything beyond the project's custom name, which is shown as its name instead.
 */
export function hasProjectSessionOverrides(
    value: ProjectManagedSettings | null | undefined,
): boolean {
    return !!value && !isProjectManagedSettingsEmpty({ ...value, displayName: undefined });
}

/**
 * Cleans and normalizes a `ProjectManagedSettings` object, returning `null` if no overrides remain.
 * Given the project's `path`, a `displayName` equal to its directory name is dropped as well.
 */
export function sanitizeProjectManagedSettings(
    value: ProjectManagedSettings,
    options?: { path?: string | null },
): ProjectManagedSettings | null {
    const next: ProjectManagedSettings = {};

    const displayName = sanitizeProjectDisplayName(value.displayName, options?.path);
    if (displayName) {
        next.displayName = displayName;
    }

    if (value.defaultAgent) {
        next.defaultAgent = value.defaultAgent;
    }

    const trimmedModel = value.defaultModelMode?.trim();
    if (trimmedModel) {
        next.defaultModelMode = trimmedModel;
    }

    if (value.defaultPermissionMode) {
        next.defaultPermissionMode = value.defaultPermissionMode;
    }

    if (value.mcpOverrides) {
        const cleanedOverrides: Record<string, ProjectMcpOverride> = {};
        for (const [serverKey, override] of Object.entries(value.mcpOverrides)) {
            const trimmedKey = serverKey.trim();
            if (!trimmedKey || override === 'inherit') continue;
            cleanedOverrides[trimmedKey] = override;
        }
        if (Object.keys(cleanedOverrides).length > 0) {
            next.mcpOverrides = cleanedOverrides;
        }
    }

    if (value.envVars && value.envVars.length > 0) {
        const deduped = new Map<string, ProjectEnvVar>();
        for (const item of value.envVars) {
            const trimmedKey = item.key.trim();
            if (!trimmedKey) continue;
            deduped.set(trimmedKey, {
                key: trimmedKey,
                value: item.value,
                ...(item.secret ? { secret: true } : {}),
            });
        }
        if (deduped.size > 0) {
            next.envVars = Array.from(deduped.values());
        }
    }

    if (isProjectManagedSettingsEmpty(next)) {
        return null;
    }

    if (typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt)) {
        next.updatedAt = value.updatedAt;
    }

    return next;
}

/**
 * Immutably merges a partial update into `map` for `(machineId, path)` under the canonical key.
 * Explicit `undefined` values in `patch` clear the corresponding fields. When no overrides remain,
 * the entry is removed from the returned map.
 */
export function mergeProjectManagedSettings(
    map: ProjectManagedSettingsMap | null | undefined,
    machineId: string,
    path: string,
    patch: Partial<ProjectManagedSettings>,
    now: number = Date.now(),
): ProjectManagedSettingsMap {
    const cleanMachineId = machineId.trim();
    const normalizedPath = normalizeProjectPath(path);
    const nextMap: ProjectManagedSettingsMap = { ...(map ?? {}) };

    if (!cleanMachineId || !normalizedPath) {
        return nextMap;
    }

    const canonicalKey = normalizeProjectSettingsKey(cleanMachineId, normalizedPath);
    const existing = getProjectManagedSettings(map, cleanMachineId, normalizedPath) ?? {};

    // Remove any legacy/unnormalized alias keys for the same (machineId, path)
    for (const key of Object.keys(nextMap)) {
        if (key === canonicalKey) continue;
        const parsed = parseProjectSettingsKey(key);
        if (parsed && parsed.machineId === cleanMachineId && parsed.path === normalizedPath) {
            delete nextMap[key];
        }
    }

    const merged: ProjectManagedSettings = {
        ...existing,
        ...patch,
    };

    const sanitized = sanitizeProjectManagedSettings(merged, { path: normalizedPath });
    if (!sanitized) {
        delete nextMap[canonicalKey];
        return nextMap;
    }

    nextMap[canonicalKey] = {
        ...sanitized,
        updatedAt: patch.updatedAt ?? now,
    };
    return nextMap;
}

/**
 * Returns the effective project MCP override (`'inherit' | 'on' | 'off'`) for a server key.
 */
export function getProjectMcpOverride(
    settings: ProjectManagedSettings | null | undefined,
    serverKey: string,
): ProjectMcpOverride {
    return settings?.mcpOverrides?.[serverKey] ?? 'inherit';
}

/**
 * Convenience helper to update a single server's MCP override for a project.
 */
export function setProjectMcpOverride(
    map: ProjectManagedSettingsMap | null | undefined,
    machineId: string,
    path: string,
    serverKey: string,
    override: ProjectMcpOverride,
    now: number = Date.now(),
): ProjectManagedSettingsMap {
    const existing = getProjectManagedSettings(map, machineId, path);
    const nextOverrides: Record<string, ProjectMcpOverride> = {
        ...(existing?.mcpOverrides ?? {}),
    };
    if (override === 'inherit') {
        delete nextOverrides[serverKey];
    } else {
        nextOverrides[serverKey] = override;
    }
    return mergeProjectManagedSettings(
        map,
        machineId,
        path,
        {
            mcpOverrides: Object.keys(nextOverrides).length > 0 ? nextOverrides : undefined,
        },
        now,
    );
}

/**
 * Generates a safe, unique `.md` filename compatible with the daemon's `SAFE_MEMORY_FILENAME_RE`
 * (`^[a-zA-Z0-9][a-zA-Z0-9._-]*\.md$`) and never colliding with `MEMORY.md` or existing files.
 */
export function slugifyMemoryFilename(
    titleOrContent: string,
    memoryType?: string,
    existingFilenames: readonly string[] = [],
    now: number = Date.now(),
): string {
    const typePrefix = (memoryType ?? 'note')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'note';

    const asciiSlug = titleOrContent
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 40)
        .replace(/_+$/g, '');

    let baseStem = asciiSlug
        ? `${typePrefix}_${asciiSlug}`
        : `${typePrefix}_${now.toString(36)}`;

    if (baseStem.toUpperCase() === 'MEMORY') {
        baseStem = `${typePrefix}_memory`;
    }
    if (!/^[a-zA-Z0-9]/.test(baseStem)) {
        baseStem = `m_${baseStem}`;
    }

    const existingLower = new Set(existingFilenames.map((name) => name.toLowerCase()));
    existingLower.add('memory.md');

    let candidate = `${baseStem}.md`;
    let suffix = 2;
    while (existingLower.has(candidate.toLowerCase())) {
        candidate = `${baseStem}_${suffix}.md`;
        suffix += 1;
    }
    return candidate;
}

// ─── Claude Memory Display Helpers ────────────────────────────

function normalizeNameToken(value: string): string {
    return value.trim().toLowerCase().replace(/[\s_-]+/g, '');
}

/**
 * Determines whether a memory file's `filename` adds distinct information beyond `title`.
 * - Always hides `MEMORY.md` (index file).
 * - Hides `filename` when its stem (without `.md`, ignoring case, spaces, `-`, `_`, and optional
 *   leading `<memoryType>_` prefix) is equivalent to `title`.
 */
export function shouldShowMemoryFilename(
    title: string,
    filename: string,
    options?: { isIndex?: boolean; memoryType?: string },
): boolean {
    if (options?.isIndex) return false;
    const trimmedFilename = filename.trim();
    if (!trimmedFilename || trimmedFilename.toLowerCase() === 'memory.md') {
        return false;
    }

    const stem = trimmedFilename.replace(/\.md$/i, '');
    if (!stem) return false;

    const normTitle = normalizeNameToken(title);
    if (!normTitle) return true;

    const normStem = normalizeNameToken(stem);
    if (normTitle === normStem) {
        return false;
    }

    const memoryType = options?.memoryType?.trim();
    if (memoryType) {
        const lowerStem = stem.toLowerCase();
        const lowerType = memoryType.toLowerCase();
        if (
            (lowerStem.startsWith(`${lowerType}_`) || lowerStem.startsWith(`${lowerType}-`) || lowerStem.startsWith(`${lowerType} `))
            && normalizeNameToken(stem.slice(memoryType.length + 1)) === normTitle
        ) {
            return false;
        }
    }

    return true;
}

/**
 * Extracts a clean plain-text preview for a Claude memory file (preferring frontmatter `description`,
 * falling back to the first non-heading body paragraph).
 */
export function extractMemoryPreview(
    description: string | undefined,
    content: string,
    title?: string,
): string {
    const trimmedDesc = description?.trim();
    if (trimmedDesc) return trimmedDesc;

    const withoutFrontmatter = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
    const lines = withoutFrontmatter.split(/\r?\n/);
    const normTitle = title ? normalizeNameToken(title) : '';

    const bodyLines: string[] = [];
    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed) {
            if (bodyLines.length > 0) break;
            continue;
        }
        // Skip leading heading if it duplicates the card title
        const headingMatch = trimmed.match(/^#{1,6}\s+(.+)$/);
        if (headingMatch && bodyLines.length === 0 && normTitle && normalizeNameToken(headingMatch[1]) === normTitle) {
            continue;
        }
        bodyLines.push(trimmed.replace(/^#{1,6}\s+/, '').replace(/^[-*+]\s+/, ''));
    }
    return bodyLines.join(' ').replace(/\s+/g, ' ').trim();
}

// ─── Installed Agent Visibility Helpers ───────────────────────

/**
 * Extracts the set of installed agent IDs reported by `machine.daemonState?.agentClis`.
 * Returns `null` when unknown (missing or empty array, e.g. older daemons) so callers fall back
 * conservatively to showing all options.
 */
export function getInstalledMachineAgents(
    agentClis: ReadonlyArray<{ agent: string }> | null | undefined,
): Set<ProjectAgent> | null {
    if (!agentClis || agentClis.length === 0) {
        return null;
    }
    const installed = new Set<ProjectAgent>();
    for (const entry of agentClis) {
        if (isModelListingAgent(entry.agent)) {
            installed.add(entry.agent);
        }
    }
    return installed.size > 0 ? installed : null;
}

function isAgentMatchInstalled(
    installedAgents: ReadonlySet<ProjectAgent>,
    agent: ProjectAgent,
): boolean {
    if (installedAgents.has(agent)) return true;
    // Qoder CN uses the same `.qoder` / `AGENTS.md` ecosystem as Qoder
    if (agent === 'qoder' && installedAgents.has('qodercn')) return true;
    return false;
}

/**
 * Whether the Claude Project Memory module should be shown for this machine & project.
 * Visible if `agentClis` is unknown (`null`), `claude` is installed, or project already has Claude memories.
 */
export function shouldShowClaudeMemoryModule(
    installedAgents: ReadonlySet<ProjectAgent> | null,
    snapshot: ProjectConfigInspectResponse | null | undefined,
): boolean {
    if (installedAgents === null) return true;
    if (installedAgents.has('claude')) return true;
    return (snapshot?.claudeMemories.files.length ?? 0) > 0;
}

/**
 * Filters missing (creatable) instruction template files to those relevant to the machine's installed agents.
 * Always keeps all missing templates when `installedAgents` is unknown (`null`).
 */
export function filterCreatableInstructionFiles(
    files: readonly ProjectInstructionFile[],
    installedAgents: ReadonlySet<ProjectAgent> | null,
): ProjectInstructionFile[] {
    const missing = files.filter((file) => !file.exists);
    if (installedAgents === null) return missing;
    return missing.filter((file) =>
        file.agents.some((agent) => isAgentMatchInstalled(installedAgents, agent)),
    );
}

/**
 * Filters directory trust states to agents installed on the machine or already configured (`status !== 'unset'`).
 * Always keeps all trust states when `installedAgents` is unknown (`null`).
 */
export function filterVisibleTrustStates(
    trustStates: readonly ProjectTrustState[],
    installedAgents: ReadonlySet<ProjectAgent> | null,
): ProjectTrustState[] {
    if (installedAgents === null) return [...trustStates];
    return trustStates.filter(
        (state) => state.status !== 'unset' || isAgentMatchInstalled(installedAgents, state.agent),
    );
}
