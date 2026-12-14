import * as React from 'react';
import {
    Keyboard,
    Platform,
    Pressable,
    Text,
    TextInput,
    View,
} from 'react-native';
import { BottomSheetModal, BottomSheetScrollView, BottomSheetTextInput } from '@gorhom/bottom-sheet';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { AppBottomSheet } from '@/components/AppBottomSheet';
import { sheetFill, sheetSafeAreaBottom } from '@/components/glassSheet';
import { Typography } from '@/constants/Typography';
import { Switch } from '@/components/Switch';
import { Modal } from '@/modal';
import { useSettingMutable } from '@/sync/storage';
import { t } from '@/text';
import {
    filterQuickCommands,
    formatRepoKeyLabel,
    MAX_QUICK_COMMAND_CONTENT_LENGTH,
    MAX_QUICK_COMMAND_NAME_LENGTH,
    MAX_QUICK_COMMANDS,
    removeQuickCommand,
    upsertQuickCommand,
    type QuickCommand,
    type QuickCommandAction,
    type QuickCommandScope,
    type QuickCommandValidationError,
} from '@/utils/quickCommands';

export interface QuickCommandsSheetProps {
    visible: boolean;
    /** Default surface filter: `'agent-prompt'` in chat, `'terminal-command'` in terminal, `'all'` in settings. */
    mode: 'agent-prompt' | 'terminal-command' | 'manage';
    /** Repository scope key for the current session or terminal, if any. */
    repoKey?: string;
    /** Optional candidate repository scope keys (e.g. `[githubRepo, worktreeBasePath, path]`) for cross-surface matching. */
    repoKeys?: readonly (string | null | undefined)[];
    /** Called when user triggers a quick command from picker mode. */
    onTrigger?: (command: QuickCommand) => void;
    onClose: () => void;
}

type ViewState = 'list' | 'edit';

const SheetTextInput = Platform.OS === 'web' ? TextInput : BottomSheetTextInput;
const SNAP_POINTS = ['75%'];

function validationErrorMessage(code: QuickCommandValidationError): string {
    switch (code) {
        case 'name-required':
            return t('quickCommands.validation.nameRequired');
        case 'name-too-long':
            return t('quickCommands.validation.nameTooLong', { max: MAX_QUICK_COMMAND_NAME_LENGTH });
        case 'content-required':
            return t('quickCommands.validation.contentRequired');
        case 'content-too-long':
            return t('quickCommands.validation.contentTooLong', { max: MAX_QUICK_COMMAND_CONTENT_LENGTH });
        case 'repo-key-required':
            return t('quickCommands.validation.repoKeyRequired');
        case 'max-limit-reached':
            return t('quickCommands.validation.maxLimitReached', { max: MAX_QUICK_COMMANDS });
    }
}

export const QuickCommandsSheet = React.memo(({
    visible,
    mode,
    repoKey,
    repoKeys,
    onTrigger,
    onClose,
}: QuickCommandsSheetProps) => {
    const { theme } = useUnistyles();
    const safeArea = useSafeAreaInsets();
    const sheetRef = React.useRef<BottomSheetModal>(null);
    const presentedRef = React.useRef(false);
    const [quickCommands, setQuickCommands] = useSettingMutable('quickCommands');
    const [viewState, setViewState] = React.useState<ViewState>('list');
    const [isManaging, setIsManaging] = React.useState(mode === 'manage');
    const [searchQuery, setSearchQuery] = React.useState('');

    // Editor form state
    const [editingId, setEditingId] = React.useState<string | undefined>(undefined);
    const [name, setName] = React.useState('');
    const [content, setContent] = React.useState('');
    const [scope, setScope] = React.useState<QuickCommandScope>('global');
    const [customRepoKey, setCustomRepoKey] = React.useState('');
    const [action, setAction] = React.useState<QuickCommandAction>(
        mode === 'terminal-command' ? 'terminal-command' : 'agent-prompt',
    );
    const [autoSubmit, setAutoSubmit] = React.useState(mode === 'terminal-command');
    const [formError, setFormError] = React.useState<string | null>(null);

    React.useEffect(() => {
        if (visible && !presentedRef.current) {
            presentedRef.current = true;
            Keyboard.dismiss();
            setViewState('list');
            setIsManaging(mode === 'manage');
            setSearchQuery('');
            setFormError(null);
            sheetRef.current?.present();
        } else if (!visible && presentedRef.current) {
            presentedRef.current = false;
            sheetRef.current?.dismiss();
        }
    }, [visible, mode]);

    const handleDismiss = React.useCallback(() => {
        if (!presentedRef.current) return;
        presentedRef.current = false;
        onClose();
    }, [onClose]);

    const handleClosePress = React.useCallback(() => {
        sheetRef.current?.dismiss();
    }, []);

    const openNewEditor = React.useCallback(() => {
        setEditingId(undefined);
        setName('');
        setContent('');
        setScope(repoKey ? 'repo' : 'global');
        setCustomRepoKey(repoKey ?? '');
        const defaultAction: QuickCommandAction = mode === 'terminal-command' ? 'terminal-command' : 'agent-prompt';
        setAction(defaultAction);
        setAutoSubmit(defaultAction === 'terminal-command');
        setFormError(null);
        setViewState('edit');
    }, [mode, repoKey]);

    const openEditEditor = React.useCallback((item: QuickCommand) => {
        setEditingId(item.id);
        setName(item.name);
        setContent(item.content);
        setScope(item.scope);
        setCustomRepoKey(item.repoKey ?? repoKey ?? '');
        setAction(item.action);
        setAutoSubmit(item.autoSubmit ?? item.action === 'terminal-command');
        setFormError(null);
        setViewState('edit');
    }, [repoKey]);

    const handleSave = React.useCallback(() => {
        const result = upsertQuickCommand(quickCommands, {
            id: editingId,
            name,
            scope,
            repoKey: scope === 'repo' ? (customRepoKey.trim() || repoKey) : undefined,
            action,
            content,
            autoSubmit,
        });
        if (!result.ok) {
            setFormError(validationErrorMessage(result.error));
            return;
        }
        setQuickCommands(result.commands);
        setFormError(null);
        setViewState('list');
    }, [quickCommands, editingId, name, scope, customRepoKey, repoKey, action, content, autoSubmit, setQuickCommands]);

    const handleDelete = React.useCallback(async (item: QuickCommand) => {
        const confirmed = await Modal.confirm(
            t('quickCommands.deleteTitle'),
            t('quickCommands.deleteConfirm', { name: item.name }),
            { confirmText: t('common.delete'), cancelText: t('common.cancel'), destructive: true },
        );
        if (!confirmed) return;
        setQuickCommands(removeQuickCommand(quickCommands, item.id));
    }, [quickCommands, setQuickCommands]);

    const filteredCommands = React.useMemo(() => {
        return filterQuickCommands(quickCommands, {
            action: isManaging ? 'all' : mode === 'manage' ? 'all' : mode,
            repoKey,
            repoKeys,
            includeAllRepos: isManaging || mode === 'manage',
            query: searchQuery,
        });
    }, [quickCommands, isManaging, mode, repoKey, repoKeys, searchQuery]);

    const repoCommands = React.useMemo(
        () => filteredCommands.filter((item) => item.scope === 'repo'),
        [filteredCommands],
    );
    const globalCommands = React.useMemo(
        () => filteredCommands.filter((item) => item.scope === 'global'),
        [filteredCommands],
    );

    const repoLabel = formatRepoKeyLabel(repoKey);
    const controlFill = sheetFill(theme.colors.surface);
    const bottomPadding = sheetSafeAreaBottom(safeArea.bottom) + 16;

    const renderCommandRow = (item: QuickCommand) => {
        const canTrigger = !isManaging && mode !== 'manage' && !!onTrigger;
        const isTerminal = item.action === 'terminal-command';
        return (
            <Pressable
                key={item.id}
                onPress={() => {
                    if (canTrigger) {
                        onTrigger?.(item);
                        handleClosePress();
                    } else {
                        openEditEditor(item);
                    }
                }}
                style={({ pressed }) => [
                    styles.commandRow,
                    { backgroundColor: controlFill },
                    pressed && styles.pressed,
                ]}
            >
                <View style={styles.commandIconBox}>
                    <Ionicons
                        name={isTerminal ? 'terminal-outline' : 'flash-outline'}
                        size={16}
                        color={isTerminal ? theme.colors.textSecondary : theme.colors.textLink}
                    />
                </View>
                <View style={styles.commandBody}>
                    <View style={styles.commandTitleRow}>
                        <Text style={styles.commandName} numberOfLines={1}>{item.name}</Text>
                        {item.autoSubmit && (
                            <View style={styles.autoBadge}>
                                <Text style={styles.autoBadgeText}>{t('quickCommands.autoSubmitShort')}</Text>
                            </View>
                        )}
                        {item.scope === 'repo' && item.repoKey && isManaging && (
                            <View style={styles.scopePill}>
                                <Text style={styles.scopePillText} numberOfLines={1}>
                                    {formatRepoKeyLabel(item.repoKey)}
                                </Text>
                            </View>
                        )}
                    </View>
                    <Text style={styles.commandPreview} numberOfLines={2}>
                        {item.content}
                    </Text>
                </View>
                {isManaging ? (
                    <View style={styles.rowActions}>
                        <Pressable
                            onPress={(event) => {
                                event?.stopPropagation?.();
                                openEditEditor(item);
                            }}
                            hitSlop={8}
                            style={({ pressed }) => [styles.rowActionBtn, pressed && styles.pressed]}
                        >
                            <Ionicons name="create-outline" size={16} color={theme.colors.textSecondary} />
                        </Pressable>
                        <Pressable
                            onPress={(event) => {
                                event?.stopPropagation?.();
                                void handleDelete(item);
                            }}
                            hitSlop={8}
                            style={({ pressed }) => [styles.rowActionBtn, pressed && styles.pressed]}
                        >
                            <Ionicons name="trash-outline" size={16} color={theme.colors.status.error} />
                        </Pressable>
                    </View>
                ) : (
                    <Ionicons
                        name={item.autoSubmit ? 'play-outline' : 'return-down-back-outline'}
                        size={16}
                        color={theme.colors.textSecondary}
                    />
                )}
            </Pressable>
        );
    };

    return (
        <AppBottomSheet
            ref={sheetRef}
            snapPoints={SNAP_POINTS}
            enableDynamicSizing={false}
            onDismiss={handleDismiss}
        >
            <View style={styles.container}>
                <View style={styles.header}>
                    <View style={styles.headerLeft}>
                        {viewState === 'edit' && (
                            <Pressable
                                onPress={() => setViewState('list')}
                                hitSlop={8}
                                style={({ pressed }) => [
                                    styles.headerIconBtn,
                                    { backgroundColor: controlFill },
                                    pressed && styles.pressed,
                                ]}
                            >
                                <Ionicons name="chevron-back" size={20} color={theme.colors.text} />
                            </Pressable>
                        )}
                        <Text style={styles.title}>
                            {viewState === 'edit'
                                ? (editingId ? t('quickCommands.editTitle') : t('quickCommands.newTitle'))
                                : t('quickCommands.title')}
                        </Text>
                        {viewState === 'list' && (
                            <Text style={[styles.countBadge, { backgroundColor: controlFill }]}>
                                {quickCommands.length}/{MAX_QUICK_COMMANDS}
                            </Text>
                        )}
                    </View>
                    <View style={styles.headerRight}>
                        {viewState === 'list' && mode !== 'manage' && (
                            <Pressable
                                onPress={() => setIsManaging((prev) => !prev)}
                                hitSlop={6}
                                style={({ pressed }) => [
                                    styles.headerTextBtn,
                                    { backgroundColor: controlFill },
                                    pressed && styles.pressed,
                                ]}
                            >
                                <Text style={styles.headerTextBtnLabel}>
                                    {isManaging ? t('common.ok') : t('quickCommands.manage')}
                                </Text>
                            </Pressable>
                        )}
                        {viewState === 'list' && (
                            <Pressable
                                onPress={openNewEditor}
                                hitSlop={6}
                                accessibilityRole="button"
                                accessibilityLabel={t('quickCommands.newTitle')}
                                style={({ pressed }) => [
                                    styles.headerIconBtn,
                                    { backgroundColor: controlFill },
                                    pressed && styles.pressed,
                                ]}
                            >
                                <Ionicons name="add" size={22} color={theme.colors.textLink} />
                            </Pressable>
                        )}
                        <Pressable
                            onPress={handleClosePress}
                            hitSlop={8}
                            accessibilityRole="button"
                            accessibilityLabel={t('common.cancel')}
                            style={({ pressed }) => [
                                styles.headerIconBtn,
                                { backgroundColor: controlFill },
                                pressed && styles.pressed,
                            ]}
                        >
                            <Ionicons name="close" size={18} color={theme.colors.textSecondary} />
                        </Pressable>
                    </View>
                </View>

                {viewState === 'list' ? (
                    <>
                        <View style={[styles.searchBox, { backgroundColor: controlFill }]}>
                            <Ionicons name="search-outline" size={16} color={theme.colors.textSecondary} />
                            <SheetTextInput
                                value={searchQuery}
                                onChangeText={setSearchQuery}
                                placeholder={t('quickCommands.searchPlaceholder')}
                                placeholderTextColor={theme.colors.textSecondary}
                                style={styles.searchInput}
                            />
                            {searchQuery.length > 0 && (
                                <Pressable onPress={() => setSearchQuery('')} hitSlop={8}>
                                    <Ionicons name="close-circle" size={16} color={theme.colors.textSecondary} />
                                </Pressable>
                            )}
                        </View>

                        <BottomSheetScrollView
                            style={styles.listScroll}
                            contentContainerStyle={[styles.listContent, { paddingBottom: bottomPadding }]}
                            keyboardShouldPersistTaps="handled"
                        >
                            {filteredCommands.length === 0 ? (
                                <View style={styles.emptyBox}>
                                    <Ionicons name="flash-outline" size={28} color={theme.colors.textSecondary} />
                                    <Text style={styles.emptyTitle}>{t('quickCommands.emptyTitle')}</Text>
                                    <Text style={styles.emptySubtitle}>{t('quickCommands.emptySubtitle')}</Text>
                                    <Pressable
                                        onPress={openNewEditor}
                                        style={({ pressed }) => [styles.primaryBtn, pressed && styles.pressed]}
                                    >
                                        <Text style={styles.primaryBtnText}>{t('quickCommands.createFirst')}</Text>
                                    </Pressable>
                                </View>
                            ) : (
                                <>
                                    {repoCommands.length > 0 && (
                                        <View style={styles.section}>
                                            <Text style={styles.sectionTitle}>
                                                {repoLabel && !isManaging
                                                    ? t('quickCommands.scopeRepoNamed', { repo: repoLabel })
                                                    : t('quickCommands.scopeRepo')}
                                            </Text>
                                            {repoCommands.map(renderCommandRow)}
                                        </View>
                                    )}
                                    {globalCommands.length > 0 && (
                                        <View style={styles.section}>
                                            <Text style={styles.sectionTitle}>{t('quickCommands.scopeGlobal')}</Text>
                                            {globalCommands.map(renderCommandRow)}
                                        </View>
                                    )}
                                </>
                            )}
                        </BottomSheetScrollView>
                    </>
                ) : (
                    <BottomSheetScrollView
                        style={styles.listScroll}
                        contentContainerStyle={[styles.formContent, { paddingBottom: bottomPadding }]}
                        keyboardShouldPersistTaps="handled"
                    >
                        <View style={styles.field}>
                            <Text style={styles.fieldLabel}>{t('quickCommands.nameLabel')}</Text>
                            <SheetTextInput
                                value={name}
                                onChangeText={setName}
                                placeholder={t('quickCommands.namePlaceholder')}
                                placeholderTextColor={theme.colors.textSecondary}
                                maxLength={MAX_QUICK_COMMAND_NAME_LENGTH}
                                style={[styles.textInput, { backgroundColor: controlFill }]}
                            />
                        </View>

                        <View style={styles.field}>
                            <Text style={styles.fieldLabel}>{t('quickCommands.scopeLabel')}</Text>
                            <View style={styles.segmentedRow}>
                                <Pressable
                                    onPress={() => setScope('global')}
                                    style={[
                                        styles.segmentBtn,
                                        { backgroundColor: controlFill },
                                        scope === 'global' && styles.segmentBtnActive,
                                    ]}
                                >
                                    <Text style={[styles.segmentLabel, scope === 'global' && styles.segmentLabelActive]}>
                                        {t('quickCommands.scopeGlobal')}
                                    </Text>
                                </Pressable>
                                <Pressable
                                    onPress={() => {
                                        setScope('repo');
                                        if (!customRepoKey && repoKey) setCustomRepoKey(repoKey);
                                    }}
                                    style={[
                                        styles.segmentBtn,
                                        { backgroundColor: controlFill },
                                        scope === 'repo' && styles.segmentBtnActive,
                                    ]}
                                >
                                    <Text style={[styles.segmentLabel, scope === 'repo' && styles.segmentLabelActive]}>
                                        {t('quickCommands.scopeRepo')}
                                    </Text>
                                </Pressable>
                            </View>
                        </View>

                        {scope === 'repo' && (
                            <View style={styles.field}>
                                <Text style={styles.fieldLabel}>{t('quickCommands.repoKeyLabel')}</Text>
                                <SheetTextInput
                                    value={customRepoKey}
                                    onChangeText={setCustomRepoKey}
                                    placeholder={repoKey || t('quickCommands.repoKeyPlaceholder')}
                                    placeholderTextColor={theme.colors.textSecondary}
                                    style={[styles.textInput, { backgroundColor: controlFill }]}
                                    autoCapitalize="none"
                                    autoCorrect={false}
                                />
                            </View>
                        )}

                        <View style={styles.field}>
                            <Text style={styles.fieldLabel}>{t('quickCommands.actionLabel')}</Text>
                            <View style={styles.segmentedRow}>
                                <Pressable
                                    onPress={() => setAction('agent-prompt')}
                                    style={[
                                        styles.segmentBtn,
                                        { backgroundColor: controlFill },
                                        action === 'agent-prompt' && styles.segmentBtnActive,
                                    ]}
                                >
                                    <Text style={[styles.segmentLabel, action === 'agent-prompt' && styles.segmentLabelActive]}>
                                        {t('quickCommands.actionPrompt')}
                                    </Text>
                                </Pressable>
                                <Pressable
                                    onPress={() => setAction('terminal-command')}
                                    style={[
                                        styles.segmentBtn,
                                        { backgroundColor: controlFill },
                                        action === 'terminal-command' && styles.segmentBtnActive,
                                    ]}
                                >
                                    <Text style={[styles.segmentLabel, action === 'terminal-command' && styles.segmentLabelActive]}>
                                        {t('quickCommands.actionTerminal')}
                                    </Text>
                                </Pressable>
                            </View>
                        </View>

                        <View style={styles.field}>
                            <View style={styles.fieldLabelRow}>
                                <Text style={styles.fieldLabel}>{t('quickCommands.contentLabel')}</Text>
                                <Text style={styles.charCounter}>
                                    {content.length}/{MAX_QUICK_COMMAND_CONTENT_LENGTH}
                                </Text>
                            </View>
                            <SheetTextInput
                                value={content}
                                onChangeText={setContent}
                                placeholder={action === 'terminal-command'
                                    ? t('quickCommands.contentPlaceholderTerminal')
                                    : t('quickCommands.contentPlaceholderPrompt')}
                                placeholderTextColor={theme.colors.textSecondary}
                                multiline
                                textAlignVertical="top"
                                maxLength={MAX_QUICK_COMMAND_CONTENT_LENGTH}
                                style={[styles.textInput, styles.textArea, { backgroundColor: controlFill }]}
                            />
                        </View>

                        <View style={[styles.switchRow, { backgroundColor: controlFill }]}>
                            <View style={styles.switchInfo}>
                                <Text style={styles.fieldLabel}>{t('quickCommands.autoSubmitLabel')}</Text>
                                <Text style={styles.switchHint}>{t('quickCommands.autoSubmitHint')}</Text>
                            </View>
                            <Switch value={autoSubmit} onValueChange={setAutoSubmit} />
                        </View>

                        {formError && (
                            <Text style={styles.errorText}>{formError}</Text>
                        )}

                        <View style={styles.formButtons}>
                            <Pressable
                                onPress={() => setViewState('list')}
                                style={({ pressed }) => [
                                    styles.secondaryBtn,
                                    { backgroundColor: controlFill },
                                    pressed && styles.pressed,
                                ]}
                            >
                                <Text style={styles.secondaryBtnText}>{t('common.cancel')}</Text>
                            </Pressable>
                            <Pressable
                                onPress={handleSave}
                                style={({ pressed }) => [styles.primaryBtn, styles.saveBtn, pressed && styles.pressed]}
                            >
                                <Text style={styles.primaryBtnText}>{t('common.save')}</Text>
                            </Pressable>
                        </View>
                    </BottomSheetScrollView>
                )}
            </View>
        </AppBottomSheet>
    );
});

const styles = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
        paddingHorizontal: 16,
        paddingTop: 4,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginBottom: 12,
    },
    headerLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    headerRight: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    title: {
        fontSize: 16,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    countBadge: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        backgroundColor: theme.colors.surfaceHigh,
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 6,
        ...Typography.default(),
    },
    headerIconBtn: {
        width: 30,
        height: 30,
        borderRadius: 15,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.surfaceHigh,
    },
    headerTextBtn: {
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 8,
        backgroundColor: theme.colors.surfaceHigh,
    },
    headerTextBtnLabel: {
        fontSize: 12,
        color: theme.colors.textLink,
        ...Typography.default('semiBold'),
    },
    searchBox: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        backgroundColor: theme.colors.surfaceHigh,
        borderRadius: 10,
        paddingHorizontal: 10,
        height: 36,
        marginBottom: 12,
    },
    searchInput: {
        flex: 1,
        fontSize: 14,
        color: theme.colors.text,
        ...Typography.default(),
    },
    listScroll: {
        flex: 1,
    },
    listContent: {
        gap: 14,
        paddingBottom: 8,
    },
    section: {
        gap: 6,
    },
    sectionTitle: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        textTransform: 'uppercase',
        paddingHorizontal: 4,
        ...Typography.default('semiBold'),
    },
    commandRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        backgroundColor: theme.colors.surfaceHigh,
        borderRadius: 12,
        paddingHorizontal: 12,
        paddingVertical: 10,
    },
    commandIconBox: {
        width: 30,
        height: 30,
        borderRadius: 8,
        backgroundColor: theme.colors.surfaceHighest,
        alignItems: 'center',
        justifyContent: 'center',
    },
    commandBody: {
        flex: 1,
        minWidth: 0,
        gap: 2,
    },
    commandTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    commandName: {
        fontSize: 14,
        color: theme.colors.text,
        flexShrink: 1,
        ...Typography.default('semiBold'),
    },
    autoBadge: {
        backgroundColor: theme.colors.surfaceHighest,
        paddingHorizontal: 5,
        paddingVertical: 1,
        borderRadius: 4,
    },
    autoBadgeText: {
        fontSize: 10,
        color: theme.colors.textLink,
        ...Typography.default('semiBold'),
    },
    scopePill: {
        maxWidth: 120,
        backgroundColor: theme.colors.surfaceHighest,
        paddingHorizontal: 6,
        paddingVertical: 1,
        borderRadius: 4,
    },
    scopePillText: {
        fontSize: 10,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    commandPreview: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    rowActions: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    rowActionBtn: {
        width: 28,
        height: 28,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.surfaceHighest,
    },
    emptyBox: {
        alignItems: 'center',
        justifyContent: 'center',
        paddingVertical: 28,
        paddingHorizontal: 16,
        gap: 8,
    },
    emptyTitle: {
        fontSize: 15,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    emptySubtitle: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        marginBottom: 4,
        ...Typography.default(),
    },
    formContent: {
        gap: 12,
        paddingBottom: 8,
    },
    field: {
        gap: 6,
    },
    fieldLabelRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    fieldLabel: {
        fontSize: 13,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    charCounter: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    textInput: {
        backgroundColor: theme.colors.surfaceHigh,
        borderRadius: 10,
        paddingHorizontal: 12,
        paddingVertical: 10,
        fontSize: 14,
        color: theme.colors.text,
        ...Typography.default(),
    },
    textArea: {
        minHeight: 100,
    },
    segmentedRow: {
        flexDirection: 'row',
        gap: 8,
    },
    segmentBtn: {
        flex: 1,
        paddingVertical: 8,
        paddingHorizontal: 10,
        borderRadius: 10,
        backgroundColor: theme.colors.surfaceHigh,
        alignItems: 'center',
        justifyContent: 'center',
    },
    segmentBtnActive: {
        backgroundColor: theme.colors.textLink,
    },
    segmentLabel: {
        fontSize: 13,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    segmentLabelActive: {
        color: '#FFFFFF',
    },
    switchRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        backgroundColor: theme.colors.surfaceHigh,
        borderRadius: 10,
        paddingHorizontal: 12,
        paddingVertical: 10,
    },
    switchInfo: {
        flex: 1,
        gap: 2,
    },
    switchHint: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    errorText: {
        fontSize: 12,
        color: theme.colors.status.error,
        ...Typography.default(),
    },
    formButtons: {
        flexDirection: 'row',
        gap: 10,
        marginTop: 4,
    },
    primaryBtn: {
        backgroundColor: theme.colors.textLink,
        borderRadius: 10,
        paddingHorizontal: 16,
        paddingVertical: 10,
        alignItems: 'center',
        justifyContent: 'center',
    },
    saveBtn: {
        flex: 1,
    },
    primaryBtnText: {
        fontSize: 14,
        color: '#FFFFFF',
        ...Typography.default('semiBold'),
    },
    secondaryBtn: {
        flex: 1,
        backgroundColor: theme.colors.surfaceHigh,
        borderRadius: 10,
        paddingHorizontal: 16,
        paddingVertical: 10,
        alignItems: 'center',
        justifyContent: 'center',
    },
    secondaryBtnText: {
        fontSize: 14,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    pressed: {
        opacity: 0.72,
    },
}));
