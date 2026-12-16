import * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { hapticsLight } from '@/components/haptics';
import { EditSquareIcon } from '@/components/EditSquareIcon';
import { showCopiedToast } from '@/components/Toast';
import { t } from '@/text';

export interface ProjectSettingsHeaderCardProps {
    projectName: string;
    displayPath: string;
    rawPath: string;
    /** Opens the rename prompt; shows the edit button beside the name when set. */
    onRename?: () => void;
}

/**
 * Clean, borderless project identity header embedded at the top of the desktop wide sidebar.
 */
export const ProjectSettingsHeaderCard = React.memo<ProjectSettingsHeaderCardProps>(({
    projectName,
    displayPath,
    rawPath,
    onRename,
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
            <View style={styles.nameRow}>
                <Text style={styles.projectName} numberOfLines={1}>
                    {projectName}
                </Text>
                {onRename ? (
                    <Pressable
                        onPress={onRename}
                        hitSlop={8}
                        accessibilityRole="button"
                        accessibilityLabel={t('projectSettings.editProjectName')}
                        style={({ pressed, hovered }: any) => [
                            styles.renameButton,
                            (hovered || pressed) && styles.renameButtonActive,
                        ]}
                    >
                        <EditSquareIcon size={16} color={theme.colors.textSecondary} />
                    </Pressable>
                ) : null}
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
    nameRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
    },
    projectName: {
        flexShrink: 1,
        fontSize: 16,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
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
    renameButton: {
        width: 24,
        height: 24,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
        opacity: 0.7,
    },
    renameButtonActive: {
        opacity: 1,
        backgroundColor: theme.colors.surfaceHighest,
    },
    pressed: {
        opacity: 0.6,
    },
}));
