import * as React from 'react';
import { AppState, Linking, Platform } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import { useRouter } from 'expo-router';
import { useAuth } from '@/auth/AuthContext';
import { Modal } from '@/modal';
import { useHappyAction } from '@/hooks/useHappyAction';
import { disconnectGitHub, getGitHubOAuthParams } from '@/sync/apiGithub';
import { storage, useDootaskProfile, useProfile } from '@/sync/storage';
import { t } from '@/text';

export function useGitHubConnection(options?: { onDisconnected?: () => void }) {
    const auth = useAuth();
    const profile = useProfile();
    const onDisconnectedRef = React.useRef(options?.onDisconnected);
    onDisconnectedRef.current = options?.onDisconnected;

    const isGitHubConnected = !!profile.github;

    const [connectingGitHub, connectGitHub] = useHappyAction(async () => {
        if (Platform.OS === 'web') {
            const params = await getGitHubOAuthParams(auth.credentials!);
            await Linking.openURL(params.url);
        } else {
            const callbackUrl = 'happy://github-callback';
            const params = await getGitHubOAuthParams(auth.credentials!, callbackUrl);

            if (Platform.OS === 'android') {
                // Bypass openAuthSessionAsync JS polyfill on Android to avoid dangling redirect state.
                const subs: Array<{ remove(): void }> = [];
                try {
                    const done = new Promise<void>((resolve) => {
                        let settled = false;

                        subs.push(Linking.addEventListener('url', (event: { url: string }) => {
                            if (!settled && event.url.startsWith(callbackUrl)) {
                                settled = true;
                                resolve();
                            }
                        }));

                        subs.push(AppState.addEventListener('change', (state) => {
                            if (state === 'active' && !settled) {
                                setTimeout(() => {
                                    if (!settled) {
                                        settled = true;
                                        resolve();
                                    }
                                }, 2000);
                            }
                        }));
                    });

                    await WebBrowser.openBrowserAsync(params.url);
                    await done;
                } finally {
                    subs.forEach((s) => s.remove());
                }
            } else {
                const result = await WebBrowser.openAuthSessionAsync(params.url, callbackUrl);
                if (result.type === WebBrowser.WebBrowserResultType.CANCEL || result.type === WebBrowser.WebBrowserResultType.DISMISS) {
                    return;
                }
            }
        }
    }, { timeoutMs: 35_000 });

    const [disconnectingGitHub, handleDisconnectGitHub] = useHappyAction(async () => {
        const login = profile.github?.login;
        const message = login
            ? `${t('settings.githubConnected', { login })}\n\n${t('modals.disconnectGithubConfirm')}`
            : t('modals.disconnectGithubConfirm');
        const confirmed = await Modal.confirm(
            t('modals.disconnectGithub'),
            message,
            { confirmText: t('modals.disconnect'), destructive: true },
        );
        if (confirmed) {
            await disconnectGitHub(auth.credentials!);
            onDisconnectedRef.current?.();
        }
    });

    return {
        isGitHubConnected,
        githubLogin: profile.github?.login ?? null,
        connectingGitHub,
        disconnectingGitHub,
        connectGitHub,
        handleDisconnectGitHub,
    };
}

export function useDooTaskConnection(options?: { onDisconnected?: () => void }) {
    const router = useRouter();
    const dootaskProfile = useDootaskProfile();
    const onDisconnectedRef = React.useRef(options?.onDisconnected);
    onDisconnectedRef.current = options?.onDisconnected;

    const isDootaskConnected = !!dootaskProfile;

    const [connectingDootask, connectDootask] = useHappyAction(async () => {
        router.push('/settings/connect/dootask');
    });

    const [disconnectingDootask, handleDisconnectDootask] = useHappyAction(async () => {
        const profile = dootaskProfile;
        const accountInfo = profile
            ? `${t('settings.dootaskConnected', { username: profile.username })} (${profile.serverUrl})`
            : null;
        const message = accountInfo
            ? `${accountInfo}\n\n${t('dootask.disconnectConfirm')}`
            : t('dootask.disconnectConfirm');
        const confirmed = await Modal.confirm(
            t('dootask.disconnect'),
            message,
            { confirmText: t('modals.disconnect'), destructive: true },
        );
        if (!confirmed) return;

        // Unbind locally and unconditionally, before touching the network.
        storage.getState().clearDootaskData();
        onDisconnectedRef.current?.();

        if (!profile) return;

        void (async () => {
            const { dootaskLogout, dootaskDeleteAccessToken, deleteDootaskFromServer } = await import('@/sync/dootask/api');
            if (profile.mcpTokenId) {
                await dootaskDeleteAccessToken(profile.serverUrl, profile.token, profile.mcpTokenId).catch(() => {});
            }
            await Promise.allSettled([
                dootaskLogout(profile.serverUrl, profile.token),
                deleteDootaskFromServer(),
            ]);
        })().catch(() => {});
    });

    return {
        isDootaskConnected,
        dootaskProfile,
        connectingDootask,
        disconnectingDootask,
        connectDootask,
        handleDisconnectDootask,
    };
}
