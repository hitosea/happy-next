import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Keyboard, Platform, Pressable, ScrollView, View, useWindowDimensions } from 'react-native';
import { BottomSheetModal, BottomSheetScrollView, BottomSheetView } from '@gorhom/bottom-sheet';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import type { AccountQuotaSnapshot, UsageProvider } from 'happy-wire';
import { AppBottomSheet } from '@/components/AppBottomSheet';
import { sheetFill, sheetSafeAreaBottom } from '@/components/glassSheet';
import { Text } from '@/components/StyledText';
import { Modal } from '@/modal';
import { sessionGetUsage } from '@/sync/ops';
import type { Metadata, SessionCapabilities } from '@/sync/storageTypes';
import { resolveSessionAccountUsageSupport } from '@/utils/usageCommandGate';
import { formatProviderDisplayName } from './accountQuotaFormatting';
import { AccountQuotaCard } from './AccountQuotaCard';
import { t } from '@/text';

export interface AccountQuotaSheetProps {
    visible: boolean;
    sessionId: string;
    provider: UsageProvider | null;
    sessionTitle?: string | null;
    onClose: () => void;
}

export interface AccountQuotaModalProps {
    sessionId: string;
    provider: UsageProvider;
    sessionTitle?: string | null;
    onClose: () => void;
}

const stylesheet = StyleSheet.create((theme) => ({
    bodyContent: {
        paddingHorizontal: 18,
        paddingTop: 4,
        gap: 14,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    headerTitle: {
        fontSize: 16,
        fontWeight: '700',
        color: theme.colors.text,
    },
    closeButton: {
        width: 30,
        height: 30,
        borderRadius: 15,
        alignItems: 'center',
        justifyContent: 'center',
    },
    pressed: {
        opacity: 0.7,
    },
}));

function SheetContent({ children, bottomPadding, maxHeight }: {
    children: React.ReactNode;
    bottomPadding: number;
    maxHeight: number;
}) {
    const contentContainerStyle = [stylesheet.bodyContent, { paddingBottom: bottomPadding }];
    if (Platform.OS === 'web') {
        return (
            <BottomSheetView>
                <ScrollView
                    style={{ maxHeight }}
                    contentContainerStyle={contentContainerStyle}
                    keyboardShouldPersistTaps="handled"
                >
                    {children}
                </ScrollView>
            </BottomSheetView>
        );
    }
    return (
        <BottomSheetScrollView
            contentContainerStyle={contentContainerStyle}
            keyboardShouldPersistTaps="handled"
        >
            {children}
        </BottomSheetScrollView>
    );
}

export const AccountQuotaSheet: React.FC<AccountQuotaSheetProps> = ({
    visible,
    sessionId,
    provider,
    sessionTitle,
    onClose,
}) => {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const safeArea = useSafeAreaInsets();
    const { height: windowHeight } = useWindowDimensions();
    const sheetRef = useRef<BottomSheetModal>(null);
    const presentedRef = useRef(false);

    const [snapshot, setSnapshot] = useState<AccountQuotaSnapshot | null>(null);
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);
    const reqSeqRef = useRef(0);

    const loadQuota = useCallback(async (forceRefresh: boolean) => {
        if (!provider) return;
        const seq = ++reqSeqRef.current;
        if (forceRefresh) {
            setRefreshing(true);
        } else {
            setLoading(true);
        }
        try {
            const next = await sessionGetUsage(sessionId, { forceRefresh }, provider);
            if (seq !== reqSeqRef.current) return;
            setSnapshot(next);
        } finally {
            if (seq === reqSeqRef.current) {
                setLoading(false);
                setRefreshing(false);
            }
        }
    }, [provider, sessionId]);

    const shouldPresent = visible && Boolean(provider);

    useEffect(() => {
        if (shouldPresent && !presentedRef.current) {
            presentedRef.current = true;
            Keyboard.dismiss();
            setSnapshot(null);
            sheetRef.current?.present();
            void loadQuota(false);
        } else if (!shouldPresent && presentedRef.current) {
            presentedRef.current = false;
            sheetRef.current?.dismiss();
        }
    }, [shouldPresent, loadQuota]);

    const handleDismiss = useCallback(() => {
        if (!presentedRef.current) return;
        presentedRef.current = false;
        onClose();
    }, [onClose]);

    const handleClosePress = useCallback(() => {
        sheetRef.current?.dismiss();
    }, []);

    const closeFill = sheetFill(theme.colors.surface);

    return (
        <AppBottomSheet
            ref={sheetRef}
            enableDynamicSizing
            onDismiss={handleDismiss}
        >
            <SheetContent
                bottomPadding={sheetSafeAreaBottom(safeArea.bottom) + 16}
                maxHeight={Math.max(0, windowHeight - safeArea.top - 48)}
            >
                {provider ? (
                    <>
                        <View style={styles.header}>
                            <Text style={styles.headerTitle}>{t('accountQuota.title')}</Text>
                            <Pressable
                                onPress={handleClosePress}
                                style={({ pressed }) => [
                                    styles.closeButton,
                                    { backgroundColor: closeFill },
                                    pressed && styles.pressed,
                                ]}
                                hitSlop={10}
                                accessibilityRole="button"
                                accessibilityLabel={t('common.cancel')}
                            >
                                <Ionicons name="close" size={18} color={theme.colors.textSecondary} />
                            </Pressable>
                        </View>
                        <AccountQuotaCard
                            provider={provider}
                            snapshot={snapshot}
                            loading={loading}
                            refreshing={refreshing}
                            embedded
                            subtitle={sessionTitle}
                            onRefresh={() => { void loadQuota(true); }}
                        />
                    </>
                ) : null}
            </SheetContent>
        </AppBottomSheet>
    );
};

/** Backwards-compatible mounted wrapper for callers that present `AccountQuotaModal` directly. */
export const AccountQuotaModal: React.FC<AccountQuotaModalProps> = ({
    sessionId,
    provider,
    sessionTitle,
    onClose,
}) => (
    <AccountQuotaSheet
        visible
        sessionId={sessionId}
        provider={provider}
        sessionTitle={sessionTitle}
        onClose={onClose}
    />
);

export interface OpenSessionUsageCommandParams {
    sessionId: string;
    metadata: Metadata | null | undefined;
    capabilities?: SessionCapabilities | null;
    isOnline: boolean;
    sessionTitle?: string | null;
    /** Optional host callback to open `AccountQuotaSheet` inside the session screen. */
    onOpenSheet?: (provider: UsageProvider) => void;
}

/**
 * Handles a local `/usage` slash command without ever forwarding it to the AI model:
 * - Supported & online: opens the native `AccountQuotaSheet` (`AppBottomSheet`).
 * - Supported & offline: informs the user that the session is offline.
 * - Unsupported agent (Qoder, Gemini, DeepSeek DSH mode, etc.): shows a gentle explanation.
 */
export function openSessionUsageCommand(params: OpenSessionUsageCommandParams): void {
    Keyboard.dismiss();
    const support = resolveSessionAccountUsageSupport(params.metadata, params.capabilities);

    if (!support.supported || !support.provider) {
        const message = support.provider === 'deepseek'
            ? t('accountQuota.unsupportedDeepSeekNotice')
            : t('accountQuota.unsupportedNotice', {
                agent: support.provider ? formatProviderDisplayName(support.provider) : 'This agent',
            });
        Modal.alert(t('accountQuota.unsupportedTitle'), message);
        return;
    }

    if (!params.isOnline) {
        Modal.alert(t('accountQuota.title'), t('accountQuota.sessionOffline'));
        return;
    }

    if (params.onOpenSheet) {
        params.onOpenSheet(support.provider);
        return;
    }

    Modal.show({
        component: AccountQuotaModal,
        props: {
            sessionId: params.sessionId,
            provider: support.provider,
            sessionTitle: params.sessionTitle ?? null,
        },
    });
}
