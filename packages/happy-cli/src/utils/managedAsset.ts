/**
 * Ownership marker + creation-time rule for files Happy writes into an agent's global config.
 *
 * Happy ships assets out of band (`orchestrator` skill, `/preview-html` command). A file carrying
 * the marker is Happy's and is kept up to date. A file without the marker is only adopted when it
 * was created before the fixed cutoff below (a leftover from an older Happy release); a file
 * created after the cutoff is treated as the user's and left alone.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { logger } from '@/ui/logger';

const MARKER_PREFIX = '<!-- happy-managed-asset:';

/** The marker line for `name`; place it on its own line after the asset's frontmatter. */
export function managedAssetMarker(name: string): string {
  return `${MARKER_PREFIX} ${name} -->`;
}

/** True when `content` is a file this asset owns (marker present near the top, on its own line). */
export function isManagedAsset(content: string, name: string): boolean {
  return content.split(/\r?\n/, 10).includes(managedAssetMarker(name));
}

/**
 * Fixed one-time adoption cutoff, chosen once and never moved: a file created before this instant
 * is a legacy Happy asset and may be updated; a file created after it is the user's.
 */
export const MANAGED_ASSET_ADOPTION_CUTOFF_MS = Date.parse('2026-12-15T00:00:00.000Z');

/**
 * Whether writing `next` over `existing` is allowed.
 * - absent → write
 * - identical → skip
 * - marked as this asset → update
 * - unmarked and created before the fixed cutoff → adopt/update
 * - unmarked and created after the cutoff → leave it to the user
 */
export function shouldWriteManagedAsset(
  existing: string | null,
  next: string,
  name: string,
  createdAtMs?: number,
): boolean {
  if (existing === null) return true;
  if (existing === next) return false;
  if (isManagedAsset(existing, name)) return true;
  if (createdAtMs === undefined) return false;
  return createdAtMs < MANAGED_ASSET_ADOPTION_CUTOFF_MS;
}

/**
 * Writes `content` when the target is absent, marked as this asset, or an unmarked file created
 * before the fixed adoption cutoff. Best-effort: never throws.
 */
export function writeManagedAssetIfChanged(filePath: string, content: string, name: string): boolean {
  try {
    const existing = existsSync(filePath) ? readFileSync(filePath, 'utf8') : null;
    let createdAtMs: number | undefined;
    if (existing !== null) {
      try {
        const stats = statSync(filePath);
        // birthtime is 0 on some Linux filesystems; ctime is the closest available proxy.
        // If both are 0, keep it unknown so an unmarked file is preserved rather than adopted.
        const created = stats.birthtimeMs || stats.ctimeMs;
        createdAtMs = created > 0 ? created : undefined;
      } catch {
        createdAtMs = undefined;
      }
    }
    if (!shouldWriteManagedAsset(existing, content, name, createdAtMs)) {
      if (existing !== content) {
        logger.debug(`[managed-asset] keeping file created after the adoption cutoff: ${filePath}`);
      }
      return false;
    }
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, content, 'utf8');
    logger.debug(`[managed-asset] synced: ${filePath}`);
    return true;
  } catch (error) {
    logger.debug(`[managed-asset] failed to sync ${filePath}: ${error}`);
    return false;
  }
}
