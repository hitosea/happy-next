import * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { hapticsLight } from '@/components/haptics';
import { showCopiedToast } from '@/components/Toast';
import { t } from '@/text';

export interface ProjectSettingsHeaderCardProps {
    projectName: string;
    displayPath: string;
    rawPath: string;
    machineName: string;
    machineOnline: boolean;
}

/**
 * Clean, borderless project identity header embedded at the top of the desktop wide sidebar.
 */
export const ProjectSettingsHeaderCard = React.memo<ProjectSettingsHeaderCardProps>(({
    projectName,
    displayPath,
    rawPath,
    machineName,
    machineOnline,
}) => {
    const { theme } = useUnistyles();

    const handleCopyPath = React.useCallback(async () => {
        try {
            await Clipboard.setStringAsync(rawPath);
            hapticsLight();
            showCopiedToast();
        } catch {
            // Ignore clipboard errors
        }
    }, [rawPath]);

    return (
        <View style={styles.sidebarInner}>
            <Text style={styles.projectName} numberOfLines={1}>
                {projectName}
            </Text>
            <View style={styles.machineRow}>
                <View
                    style={[
                        styles.statusDot,
                        {
                            backgroundColor: machineOnline
                                ? theme.colors.status.connected
                                : theme.colors.status.disconnected,
                        },
                    ]}
                />
                <Text style={styles.machineText} numberOfLines={1}>
                    {machineName}
                    {' · '}
                    {machineOnline ? t('projectSettings.machineOnline') : t('projectSettings.machineOffline')}
                </Text>
            </View>
            <Pressable
                onPress={handleCopyPath}
                hitSlop={4}
                style={({ pressed }) => [styles.pathRow, pressed && styles.pressed]}
            >
                <Text style={styles.pathText} numberOfLines={1} ellipsizeMode="middle">
                    {displayPath}
                </Text>
                <Ionicons name="copy-outline" size={13} color={theme.colors.textSecondary} />
            </Pressable>
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    sidebarInner: {
        paddingHorizontal: 16,
        paddingTop: 16,
        paddingBottom: 14,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
        gap: 5,
    },
    projectName: {
        fontSize: 16,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    machineRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    statusDot: {
        width: 7,
        height: 7,
        borderRadius: 4,
    },
    machineText: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        flexShrink: 1,
        ...Typography.default(),
    },
    pathRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        marginTop: 1,
    },
    pathText: {
        flex: 1,
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.mono(),
    },
    pressed: {
        opacity: 0.6,
    },
}));
