import { describe, expect, it } from 'vitest';
import { isSessionNotificationsMuted } from './sessionNotifications';

describe('isSessionNotificationsMuted', () => {
  it('defaults regular sessions to unmuted and subsessions to muted', () => {
    expect(isSessionNotificationsMuted(null)).toBe(false);
    expect(isSessionNotificationsMuted(undefined)).toBe(false);
    expect(isSessionNotificationsMuted({})).toBe(false);
    expect(isSessionNotificationsMuted({ metadata: {} })).toBe(false);

    expect(isSessionNotificationsMuted({ parentSessionId: 'parent-1', metadata: {} })).toBe(true);
    expect(isSessionNotificationsMuted({ metadata: { subsession: { parentSessionId: 'parent-1' } } })).toBe(true);
    expect(isSessionNotificationsMuted({ subsession: { parentSessionId: 'parent-1' } })).toBe(true);
  });

  it('respects explicit notificationsMuted overrides on both sessions and subsessions', () => {
    expect(isSessionNotificationsMuted({ metadata: { notificationsMuted: true } })).toBe(true);
    expect(isSessionNotificationsMuted({ notificationsMuted: true })).toBe(true);
    expect(
      isSessionNotificationsMuted({
        parentSessionId: 'parent-1',
        metadata: { notificationsMuted: false, subsession: { parentSessionId: 'parent-1' } },
      }),
    ).toBe(false);
    expect(
      isSessionNotificationsMuted({
        notificationsMuted: false,
        subsession: { parentSessionId: 'parent-1' },
      }),
    ).toBe(false);
  });
});
