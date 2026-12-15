export interface SessionMuteMetadataLike {
  notificationsMuted?: boolean | null;
  subsession?: {
    parentSessionId?: string | null;
  } | null;
}

export interface SessionMuteLike {
  parentSessionId?: string | null;
  metadata?: SessionMuteMetadataLike | null;
}

/**
 * Resolves whether push/desktop notifications are muted (Do Not Disturb) for a session:
 * - An explicit `metadata.notificationsMuted` boolean always wins (`true` = muted, `false` = unmuted).
 * - Otherwise, subsessions (having a `parentSessionId` on the session or `metadata.subsession`)
 *   default to muted (`true`), while regular sessions default to unmuted (`false`).
 */
export function isSessionNotificationsMuted(
  sessionOrMetadata: SessionMuteLike | SessionMuteMetadataLike | null | undefined,
): boolean {
  if (!sessionOrMetadata) {
    return false;
  }
  const isSessionWrapper = 'metadata' in sessionOrMetadata || 'parentSessionId' in sessionOrMetadata;
  const metadata: SessionMuteMetadataLike | null | undefined = isSessionWrapper
    ? (sessionOrMetadata as SessionMuteLike).metadata
    : (sessionOrMetadata as SessionMuteMetadataLike);

  if (typeof metadata?.notificationsMuted === 'boolean') {
    return metadata.notificationsMuted;
  }

  const parentSessionId = (isSessionWrapper ? (sessionOrMetadata as SessionMuteLike).parentSessionId : null)
    ?? metadata?.subsession?.parentSessionId
    ?? null;
  return typeof parentSessionId === 'string' && parentSessionId.trim().length > 0;
}
