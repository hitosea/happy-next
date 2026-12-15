import * as React from 'react';
import { ActivityIndicator, Platform, Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { layout } from '@/components/layout';
import type { ProjectConfigRpcErrorKind } from '@/sync/ops';
import { t } from '@/text';

export interface NativeConfigBannerProps {
    status: 'loading' | 'offline' | 'cliTooOld' | 'error';
    errorKind?: ProjectConfigRpcErrorKind;
    errorMessage?: string;
    onRetry?: () => void;
    compact?: boolean;
}

export const NativeConfigBanner = React.memo<NativeConfigBannerProps>(({
    status,
    errorMessage,
    onRetry,
    compact = false,
}) => {
    const { theme } = useUnistyles();

    if (status === 'loading') {
        return (
            <View style={styles.wrapper}>
                <View style={styles.outer}>
                    <View style={[styles.card, styles.cardNeutral, compact && styles.cardCompact]}>
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                        <Text style={styles.loadingText}>{t('projectSettings.loadingHostConfig')}</Text>
                    </View>
                </View>
            </View>
        );
    }

    const isWarning = status === 'offline' || status === 'cliTooOld';
    const iconName = status === 'offline'
        ? 'cloud-offline-outline'
        : status === 'cliTooOld'
            ? 'arrow-up-circle-outline'
            : 'alert-circle-outline';
    const title = status === 'offline'
        ? t('projectSettings.bannerOfflineTitle')
        : status === 'cliTooOld'
            ? t('projectSettings.bannerCliTooOldTitle')
            : t('projectSettings.bannerErrorTitle');
    const description = status === 'offline'
        ? t('projectSettings.bannerOfflineDesc')
        : status === 'cliTooOld'
            ? t('projectSettings.bannerCliTooOldDesc')
            : (errorMessage || t('projectSettings.bannerErrorTitle'));

    return (
        <View style={styles.wrapper}>
            <View style={styles.outer}>
                <View
                    style={[
                        styles.card,
                        isWarning ? styles.cardWarning : styles.cardError,
                        compact && styles.cardCompact,
                    ]}
                >
                    <Ionicons
                        name={iconName}
                        size={18}
                        color={isWarning ? theme.colors.box.warning.text : theme.colors.box.error.text}
                        style={styles.icon}
                    />
                    <View style={styles.body}>
                        <Text
                            style={[
                                styles.title,
                                { color: isWarning ? theme.colors.box.warning.text : theme.colors.box.error.text },
                            ]}
                        >
                            {title}
                        </Text>
                        <Text style={styles.desc}>{description}</Text>
                    </View>
                    {onRetry ? (
                        <Pressable
                            onPress={onRetry}
                            hitSlop={8}
                            style={({ pressed }) => [styles.retryBtn, pressed && styles.retryBtnPressed]}
                        >
                            <Text style={styles.retryText}>{t('projectSettings.bannerRetry')}</Text>
                        </Pressable>
                    ) : null}
                </View>
            </View>
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    wrapper: {
        alignItems: 'center',
        marginTop: 12,
    },
    outer: {
        width: '100%',
        maxWidth: layout.maxWidth,
        paddingHorizontal: Platform.select({ ios: 0, default: 4 }),
    },
    card: {
        marginHorizontal: Platform.select({ ios: 16, default: 12 }),
        borderRadius: Platform.select({ ios: 10, default: 14 }),
        paddingHorizontal: 14,
        paddingVertical: 12,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
    },
    cardCompact: {
        paddingVertical: 10,
    },
    cardNeutral: {
        backgroundColor: theme.colors.surface,
    },
    cardWarning: {
        backgroundColor: theme.colors.box.warning.background,
    },
    cardError: {
        backgroundColor: theme.colors.box.error.background,
    },
    icon: {
        alignSelf: 'flex-start',
        marginTop: 2,
    },
    body: {
        flex: 1,
        minWidth: 0,
    },
    title: {
        fontSize: 13.5,
        ...Typography.default('semiBold'),
    },
    desc: {
        fontSize: 12.5,
        lineHeight: 17.5,
        color: theme.colors.textSecondary,
        marginTop: 2,
        ...Typography.default(),
    },
    loadingText: {
        fontSize: 13.5,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    retryBtn: {
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        backgroundColor: theme.colors.surface,
    },
    retryBtnPressed: {
        opacity: 0.7,
    },
    retryText: {
        fontSize: 12.5,
        color: theme.colors.textLink,
        ...Typography.default('semiBold'),
    },
}));
