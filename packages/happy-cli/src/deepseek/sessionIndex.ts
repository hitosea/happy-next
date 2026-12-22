/**
 * DeepSeek Harness local session index, for the app's device sessions list.
 *
 * Scans `$DSH_HOME/sessions/<cwd slug>/<id>/session.v<N>.jsonl[.zstd]` with an
 * mtime/size-validated metadata cache so repeated refreshes only decompress files
 * that changed on disk.
 */

import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { userPromptText } from 'happy-wire';
import { stripAcpSessionInstructions } from '@/agent/acp/sessionInstructions';
import {
  loadSessionMetadataCache,
  normalizeSessionTitle,
  saveSessionMetadataCache,
  updateSessionMetadataCacheDiagnostics,
} from '@/cache/sessionMetadataCache';
import type { SessionCacheRuntimeStats } from '@/cache/SessionCache';
import { resolveDeepSeekHome } from '@/deepseek/constants';
import {
  decompressZstdFrames,
  extractTextBlocks,
  type DeepSeekSessionEvent,
} from '@/deepseek/transcript';

export interface DeepSeekSessionIndexEntry {
  sessionId: string;
  originalPath: string | null;
  title?: string | null;
  updatedAt?: number;
  messageCount?: number;
  gitBranch?: string | null;
}

interface DeepSeekSessionMetadataCacheEntry {
  fileMtimeMs: number;
  fileSize: number;
  skipped?: boolean;
  sessionId: string;
  originalPath: string | null;
  title: string | null;
  updatedAt?: number;
  messageCount: number;
}

const DEEPSEEK_SESSION_METADATA_CACHE_VERSION = 1;
const DEEPSEEK_SESSION_METADATA_CACHE_FILENAME = 'deepseek-session-metadata-cache.json';

export async function saveDeepSeekSessionCacheStats(
  sessionCache: SessionCacheRuntimeStats,
  dshHome: string = resolveDeepSeekHome(),
): Promise<void> {
  const rootDir = join(dshHome, 'sessions');
  await updateSessionMetadataCacheDiagnostics({
    cacheFileName: DEEPSEEK_SESSION_METADATA_CACHE_FILENAME,
    cacheVersion: DEEPSEEK_SESSION_METADATA_CACHE_VERSION,
    scopeKey: 'rootDir',
    scopeValue: rootDir,
    sessionCache,
  });
}

function parseEventTimestamp(event: DeepSeekSessionEvent): number | undefined {
  const raw = event.time ?? event.timestamp ?? event.ts;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

async function collectDeepSeekSessionFiles(sessionsDir: string): Promise<{ sessionId: string; filePath: string }[]> {
  const files: { sessionId: string; filePath: string }[] = [];
  const workspaces = await readdir(sessionsDir, { withFileTypes: true }).catch(() => []);

  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue;
    const workspaceDir = join(sessionsDir, workspace.name);
    const sessions = await readdir(workspaceDir, { withFileTypes: true }).catch(() => []);
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      const sessionDir = join(workspaceDir, session.name);
      const logs = (await readdir(sessionDir).catch(() => [] as string[]))
        .filter((name) => /^session\.v\d+\.jsonl(\.zstd)?$/.test(name))
        .sort((a, b) => Number(b.match(/\d+/)![0]) - Number(a.match(/\d+/)![0]));
      if (logs.length > 0) {
        files.push({ sessionId: session.name, filePath: join(sessionDir, logs[0]) });
      }
    }
  }

  return files;
}

async function parseDeepSeekSessionFile(
  filePath: string,
  fallbackSessionId: string,
): Promise<Omit<DeepSeekSessionMetadataCacheEntry, 'fileMtimeMs' | 'fileSize'>> {
  let rawText: string | null = null;
  try {
    rawText = filePath.endsWith('.zstd')
      ? decompressZstdFrames(await readFile(filePath))
      : await readFile(filePath, 'utf8');
  } catch {
    return { skipped: true, sessionId: fallbackSessionId, originalPath: null, title: null, messageCount: 0 };
  }

  if (!rawText) {
    return { skipped: true, sessionId: fallbackSessionId, originalPath: null, title: null, messageCount: 0 };
  }

  let sessionId = fallbackSessionId;
  let originalPath: string | null = null;
  let updatedAt: number | undefined;
  let explicitTitle: string | null = null;
  let firstUserTitle: string | null = null;
  let messageCount = 0;
  let delegated = false;

  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: Record<string, unknown>;
    try {
      const candidate: unknown = JSON.parse(trimmed);
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
      parsed = candidate as Record<string, unknown>;
    } catch {
      continue;
    }

    if (parsed.type === 'session') {
      if (typeof parsed.id === 'string' && parsed.id.trim()) sessionId = parsed.id.trim();
      if (typeof parsed.cwd === 'string' && parsed.cwd.trim()) originalPath = parsed.cwd.trim();
      if (typeof parsed.delegationDepth === 'number' && parsed.delegationDepth > 0) {
        delegated = true;
      }
      if (typeof parsed.createdAt === 'number' && Number.isFinite(parsed.createdAt) && parsed.createdAt > 0) {
        updatedAt = parsed.createdAt;
      }
      continue;
    }

    const event = parsed as DeepSeekSessionEvent;
    const ts = parseEventTimestamp(event);
    if (ts !== undefined && (updatedAt === undefined || ts > updatedAt)) {
      updatedAt = ts;
    }

    if (event.type === 'session/title') {
      const sourceKind = (event.data?.source as { kind?: unknown } | undefined)?.kind;
      const rawTitle = typeof event.data?.title === 'string' ? event.data.title.trim() : '';
      // Skip dsh's fallback title (which slices raw prompt text before stripping injected prefixes).
      if (rawTitle && sourceKind !== 'fallback') {
        explicitTitle = normalizeSessionTitle(rawTitle);
      }
      continue;
    }

    if (event.type === 'user/message') {
      const message = event.data?.message as { content?: unknown; source?: { kind?: unknown } } | undefined;
      const sourceKind = (event.data?.source as { kind?: unknown } | undefined)?.kind ?? message?.source?.kind;
      if (sourceKind && sourceKind !== 'user' && sourceKind !== 'user-rpc') continue;
      const text = userPromptText(stripAcpSessionInstructions(extractTextBlocks(message?.content ?? event.data?.content)));
      if (text?.trim()) {
        messageCount++;
        if (!firstUserTitle) {
          firstUserTitle = normalizeSessionTitle(text.trim());
        }
      }
      continue;
    }

    if (event.type === 'assistant/message') {
      const message = event.data?.message as { content?: unknown } | undefined;
      const text = extractTextBlocks(message?.content).trim();
      if (text) {
        messageCount++;
      }
    }
  }

  if (delegated || messageCount === 0) {
    return {
      skipped: true,
      sessionId,
      originalPath,
      title: null,
      updatedAt,
      messageCount: 0,
    };
  }

  return {
    sessionId,
    originalPath,
    title: explicitTitle ?? firstUserTitle,
    updatedAt,
    messageCount,
  };
}

/**
 * Lists top-level, non-empty DeepSeek Harness sessions from `$DSH_HOME/sessions/`.
 */
export async function listDeepSeekSessions(
  options: { dshHome?: string } = {},
): Promise<DeepSeekSessionIndexEntry[]> {
  const dshHome = options.dshHome ?? resolveDeepSeekHome();
  const rootDir = join(dshHome, 'sessions');
  const startedAt = new Date().toISOString();
  const startedAtMs = Date.now();

  const files = await collectDeepSeekSessionFiles(rootDir);
  const existingCacheEntries = await loadSessionMetadataCache<DeepSeekSessionMetadataCacheEntry>({
    cacheFileName: DEEPSEEK_SESSION_METADATA_CACHE_FILENAME,
    cacheVersion: DEEPSEEK_SESSION_METADATA_CACHE_VERSION,
    scopeKey: 'rootDir',
    scopeValue: rootDir,
  });
  const nextCacheEntries: Record<string, DeepSeekSessionMetadataCacheEntry> = { ...existingCacheEntries };
  const seenCacheKeys = new Set<string>();
  let cacheDirty = false;
  let filesReparsed = 0;
  let cacheHitCount = 0;
  let cacheMissCount = 0;
  let staleEntryCount = 0;
  const results: DeepSeekSessionIndexEntry[] = [];

  for (const { sessionId: dirSessionId, filePath } of files) {
    seenCacheKeys.add(filePath);

    let stats;
    try {
      stats = await stat(filePath);
    } catch {
      continue;
    }

    const cached = nextCacheEntries[filePath];
    const isCacheValid = !!(
      cached &&
      cached.fileMtimeMs === stats.mtimeMs &&
      cached.fileSize === stats.size
    );

    let metadata: DeepSeekSessionMetadataCacheEntry;
    if (isCacheValid && cached) {
      cacheHitCount++;
      metadata = cached;
    } else {
      filesReparsed++;
      cacheMissCount++;
      const parsed = await parseDeepSeekSessionFile(filePath, dirSessionId);
      metadata = {
        fileMtimeMs: stats.mtimeMs,
        fileSize: stats.size,
        ...parsed,
      };
      nextCacheEntries[filePath] = metadata;
      cacheDirty = true;
    }

    if (metadata.skipped || metadata.messageCount === 0) continue;

    results.push({
      sessionId: metadata.sessionId,
      originalPath: metadata.originalPath,
      title: metadata.title,
      updatedAt: metadata.updatedAt ?? stats.mtimeMs,
      messageCount: metadata.messageCount,
      gitBranch: null,
    });
  }

  for (const cacheKey of Object.keys(nextCacheEntries)) {
    if (seenCacheKeys.has(cacheKey)) continue;
    delete nextCacheEntries[cacheKey];
    cacheDirty = true;
    staleEntryCount++;
  }

  results.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  if (cacheDirty) {
    await saveSessionMetadataCache({
      cacheFileName: DEEPSEEK_SESSION_METADATA_CACHE_FILENAME,
      cacheVersion: DEEPSEEK_SESSION_METADATA_CACHE_VERSION,
      scopeKey: 'rootDir',
      scopeValue: rootDir,
      entries: nextCacheEntries,
      lastRun: {
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAtMs,
        filesProcessed: files.length,
        filesReparsed,
        cacheHitCount,
        cacheMissCount,
        staleEntryCount,
        resultCount: results.length,
        cacheEntryCount: Object.keys(nextCacheEntries).length,
      },
    });
  }

  return results;
}
