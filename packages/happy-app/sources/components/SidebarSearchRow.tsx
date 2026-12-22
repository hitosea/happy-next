import * as React from 'react';
import { View, Pressable, Platform } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { getDesktopPlatform } from '@/desktop/desktopWindowUtils';
import { useSessionListScope } from '@/hooks/useSessionListScope';
import { useAddMachine } from '@/hooks/useAddMachine';
import { useSessionsCreateItems } from '@/hooks/useSessionsCreateItems';
import { useOpenCommandPalette } from './CommandPalette/CommandPaletteProvider';
import { DropdownMenu } from './DropdownMenu';
import { CliUpdateIcon, cliUpdateLabel, webTitle } from './CliUpdateIndicator';
import { useSelectedMachineCliUpdate } from '@/hooks/useSelectedMachineCliUpdate';
import { useCurrentScopeMarkRead } from '@/hooks/useMarkAllRead';
import { MARK_ALL_READ_MIN_COUNT } from '@/utils/markAllRead';

// The command palette's shortcut, shown in the search field where a keyboard is expected.
function getSearchShortcutLabel(): string | null {
    const desktopPlatform = getDesktopPlatform();
    if (desktopPlatform) return desktopPlatform === 'macos' ? '⌘K' : 'Ctrl K';
    if (Platform.OS !== 'web' || typeof navigator === 'undefined') return null;
    return /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent) ? '⌘K' : 'Ctrl K';
}

// Top of the sidebar's list column: a search field that opens the command palette, and a "+" with
// the session list's create choices (new session, add machine). While the picked machine has a CLI
// update, its icon joins the "+" in one capsule and opens the CLI item on the machine page.
export const SidebarSearchRow = React.memo(() => {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const scope = useSessionListScope();
    const addMachine = useAddMachine();
    const createItems = useSessionsCreateItems(scope, addMachine);
    // Clicking the "+" itself starts a new session (the first create item); the hover menu keeps both choices.
    const newSession = createItems[0];
    const shortcut = React.useMemo(getSearchShortcutLabel, []);
    const openCommandPalette = useOpenCommandPalette();
    const cliUpdate = useSelectedMachineCliUpdate(scope.selection);
    const cliLabel = cliUpdateLabel(cliUpdate.update);
    const { unreadCount, markCurrentScopeRead } = useCurrentScopeMarkRead(scope);
    const showMarkRead = cliLabel === '' && unreadCount >= MARK_ALL_READ_MIN_COUNT;
    const markReadLabel = t('sessionScope.markAllRead');

    return (
        <View style={styles.row}>
            <Pressable
                accessibilityRole="search"
                accessibilityLabel={t('commandPalette.placeholder')}
                onPress={openCommandPalette}
                style={({ hovered, pressed }: any) => [styles.field, (hovered || pressed) && styles.fieldHovered]}
            >
                <Ionicons name="search-outline" size={15} color={theme.colors.textSecondary} />
                <Text style={styles.placeholder} numberOfLines={1}>{t('sessionScope.search')}</Text>
                {shortcut && <Text style={styles.shortcut}>{shortcut}</Text>}
            </Pressable>
            <View style={styles.capsule}>
                {cliLabel !== '' && (
                    <>
                        <Pressable
                            ref={webTitle(cliLabel)}
                            accessibilityRole="button"
                            accessibilityLabel={cliLabel}
                            onPress={cliUpdate.open}
                            style={({ hovered, pressed }: any) => [styles.capsuleButton, (hovered || pressed) && styles.fieldHovered]}
                        >
                            <CliUpdateIcon update={cliUpdate.update} size={18} />
                        </Pressable>
                        <View style={styles.capsuleDivider} />
                    </>
                )}
                {showMarkRead && (
                    <>
                        <Pressable
                            ref={webTitle(markReadLabel)}
                            accessibilityRole="button"
                            accessibilityLabel={markReadLabel}
                            onPress={markCurrentScopeRead}
                            style={({ hovered, pressed }: any) => [styles.capsuleButton, (hovered || pressed) && styles.fieldHovered]}
                        >
                            <Ionicons name="checkmark-done-outline" size={18} color={theme.colors.text} />
                        </Pressable>
                        <View style={styles.capsuleDivider} />
                    </>
                )}
                <DropdownMenu
                    openOnHover
                    placement="right"
                    items={createItems}
                    onPress={() => { if (!newSession.disabled) newSession.onPress(); }}
                    accessibilityLabel={t('sessionScope.addMenu')}
                    style={styles.capsuleButton}
                    hoveredStyle={styles.fieldHovered}
                >
                    <Ionicons name="add" size={20} color={theme.colors.text} />
                </DropdownMenu>
            </View>
        </View>
    );
});

const FIELD_HEIGHT = 34;

const stylesheet = StyleSheet.create((theme) => ({
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingTop: 10,
        paddingBottom: 6,
        paddingHorizontal: 12,
    },
    field: {
        flex: 1,
        height: FIELD_HEIGHT,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingHorizontal: 10,
        borderRadius: 8,
        // The dark surface is the sidebar's own color, so the field takes the next step up there.
        backgroundColor: theme.dark ? theme.colors.surfaceHighest : theme.colors.surface,
    },
    fieldHovered: {
        opacity: 0.85,
    },
    placeholder: {
        flex: 1,
        fontSize: 13,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    shortcut: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        opacity: 0.8,
        ...Typography.default(),
    },
    capsule: {
        height: FIELD_HEIGHT,
        flexDirection: 'row',
        alignItems: 'center',
        borderRadius: 8,
        overflow: 'hidden',
        backgroundColor: theme.dark ? theme.colors.surfaceHighest : theme.colors.surface,
    },
    capsuleButton: {
        width: FIELD_HEIGHT,
        height: FIELD_HEIGHT,
        alignItems: 'center',
        justifyContent: 'center',
    },
    // The theme's divider is the capsule's own color in the dark sidebar, so the line takes the
    // overlay divider, a faint step lighter (darker in light mode)
    capsuleDivider: {
        width: 1,
        height: 16,
        backgroundColor: theme.colors.floatingOverlay.divider,
    },
}));
