import * as React from 'react';
import {
    Keyboard,
    Platform,
    Pressable,
    ScrollView,
    Text,
    TextInput,
    View,
    useWindowDimensions,
} from 'react-native';
import { BottomSheetModal, BottomSheetScrollView, BottomSheetTextInput, BottomSheetView } from '@gorhom/bottom-sheet';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons, Octicons } from '@expo/vector-icons';
import { EditSquareIcon } from './EditSquareIcon';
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

function SheetContent({
    children,
    maxHeight,
    bottomPadding,
}: {
    children: React.ReactNode;
    maxHeight: number;
    bottomPadding: number;
}) {
    const contentContainerStyle = { paddingBottom: bottomPadding };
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

interface QuickCommandsSheetBodyProps {
    openNonce: number;
    mode: QuickCommandsSheetProps['mode'];
    repoKey?: string;
    repoKeys?: readonly (string | null | undefined)[];
    maxSheetHeight: number;
    onTrigger?: (command: QuickCommand) => void;
    onRequestClose: () => void;
}

// Keep all sheet state inside AppBottomSheet so controlled TextInput updates stay inside
// @gorhom/portal's PortalHost subtree. BottomSheetModal forwards children through a passive
// useEffect; updating controlled input state above AppBottomSheet lets React DOM restore the
// stale value before the portal updates, breaking IME composition and duplicating characters
// on desktop/web (e.g. typing "y" then "i" -> "yyi").
const QuickCommandsSheetBody = React.memo(({
    openNonce,
    mode,
    repoKey,
    repoKeys,
    maxSheetHeight,
    onTrigger,
    onRequestClose,
}: QuickCommandsSheetBodyProps) => {
    const { theme } = useUnistyles();
    const safeArea = useSafeAreaInsets();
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
    const [editingRepoKey, setEditingRepoKey] = React.useState(false);
    const [formError, setFormError] = React.useState<string | null>(null);

    const lastOpenNonceRef = React.useRef(openNonce);
    React.useEffect(() => {
        if (lastOpenNonceRef.current === openNonce) return;
        lastOpenNonceRef.current = openNonce;
        setViewState('list');
        setIsManaging(mode === 'manage');
        setSearchQuery('');
        setFormError(null);
    }, [openNonce, mode]);

    const openNewEditor = React.useCallback(() => {
        setEditingId(undefined);
        setName('');
        setContent('');
        setScope(repoKey ? 'repo' : 'global');
        setCustomRepoKey(repoKey ?? '');
        setEditingRepoKey(false);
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
        setEditingRepoKey(false);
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

    const surfaceAction = mode === 'manage' ? 'all' : mode;
    const baseVisibleCommands = React.useMemo(() => {
        return filterQuickCommands(quickCommands, {
            action: surfaceAction,
            repoKey,
            repoKeys,
            includeAllRepos: mode === 'manage',
        });
    }, [quickCommands, surfaceAction, repoKey, repoKeys, mode]);

    const filteredCommands = React.useMemo(() => {
        if (!searchQuery.trim()) {
            return baseVisibleCommands;
        }
        return filterQuickCommands(baseVisibleCommands, {
            action: surfaceAction,
            repoKey,
            repoKeys,
            includeAllRepos: mode === 'manage',
            query: searchQuery,
        });
    }, [baseVisibleCommands, surfaceAction, repoKey, repoKeys, mode, searchQuery]);

    const repoCommands = React.useMemo(
        () => filteredCommands.filter((item) => item.scope === 'repo'),
        [filteredCommands],
    );
    const globalCommands = React.useMemo(
        () => filteredCommands.filter((item) => item.scope === 'global'),
        [filteredCommands],
    );

    const repoLabel = formatRepoKeyLabel(repoKey);
    const activeRepoKeyValue = customRepoKey.trim() || repoKey || '';
    const activeRepoLabel = formatRepoKeyLabel(activeRepoKeyValue);
    const showActionPicker = mode === 'manage';
    const showRepoKeyInput = scope === 'repo' && (editingRepoKey || !activeRepoKeyValue);
    const canSaveForm = name.trim().length > 0 && content.trim().length > 0;
    const hasVisibleCommands = baseVisibleCommands.length > 0;
    const showSearchBox = baseVisibleCommands.length > 5 || searchQuery.length > 0;

    React.useEffect(() => {
        if (!hasVisibleCommands && isManaging && mode !== 'manage') {
            setIsManaging(false);
        }
    }, [hasVisibleCommands, isManaging, mode]);
    const controlFill = sheetFill(theme.colors.surface);
    const bottomPadding = sheetSafeAreaBottom(safeArea.bottom) + 20;

    const renderCommandRow = (item: QuickCommand) => {
        const canTrigger = !isManaging && mode !== 'manage' && !!onTrigger;
        const isTerminal = item.action === 'terminal-command';
        return (
            <Pressable
                key={item.id}
                onPress={() => {
                    if (canTrigger) {
                        onTrigger?.(item);
                        onRequestClose();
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
                    <Octicons
                        name={isTerminal ? 'terminal' : 'zap'}
                        size={15}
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
                            <EditSquareIcon size={16} color={theme.colors.textSecondary} />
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

    const sheetInner = (
        <View style={styles.container}>
            {viewState === 'edit' ? (
                <View style={styles.editHeader}>
                    <Pressable
                        onPress={() => setViewState('list')}
                        hitSlop={8}
                        accessibilityRole="button"
                        accessibilityLabel={t('common.back')}
                        style={({ pressed }) => [
                            styles.headerIconBtn,
                            { backgroundColor: controlFill },
                            pressed && styles.pressed,
                        ]}
                    >
                        <Ionicons name="chevron-back" size={20} color={theme.colors.text} />
                    </Pressable>
                    <View pointerEvents="none" style={styles.editHeaderTitleOverlay}>
                        <Text style={styles.editHeaderTitle} numberOfLines={1}>
                            {editingId ? t('quickCommands.editTitle') : t('quickCommands.newTitle')}
                        </Text>
                    </View>
                    <Pressable
                        onPress={handleSave}
                        hitSlop={6}
                        accessibilityRole="button"
                        accessibilityLabel={t('common.save')}
                        style={({ pressed }) => [
                            styles.headerSaveBtn,
                            !canSaveForm && styles.headerSaveBtnMuted,
                            pressed && styles.pressed,
                        ]}
                    >
                        <Text style={styles.headerSaveBtnLabel}>{t('common.save')}</Text>
                    </Pressable>
                </View>
            ) : (
                <View style={styles.header}>
                    <View style={styles.headerLeft}>
                        <Text style={styles.title}>{t('quickCommands.title')}</Text>
                        {hasVisibleCommands && (
                            <Text style={[styles.countBadge, { backgroundColor: controlFill }]}>
                                {baseVisibleCommands.length}
                            </Text>
                        )}
                    </View>
                    <View style={styles.headerRight}>
                        {(hasVisibleCommands || isManaging) && mode !== 'manage' && (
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
                        {hasVisibleCommands && (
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
                            onPress={onRequestClose}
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
            )}

            {viewState === 'list' ? (
                <>
                    {showSearchBox && (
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
                    )}

                    <View style={[styles.listContent, filteredCommands.length === 0 && styles.listContentEmpty]}>
                        {filteredCommands.length === 0 ? (
                            <View style={styles.emptyBox}>
                                <View style={styles.emptyIconBadge}>
                                    <Octicons name="zap" size={22} color={theme.colors.textLink} />
                                </View>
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
                    </View>
                </>
            ) : (
                <View style={styles.formContent}>
                    {/* Card 1: Name + Content */}
                    <View style={[styles.groupCard, { backgroundColor: controlFill }]}>
                        <SheetTextInput
                            value={name}
                            onChangeText={(text) => {
                                setName(text);
                                if (formError) setFormError(null);
                            }}
                            placeholder={t('quickCommands.namePlaceholder')}
                            placeholderTextColor={theme.colors.textSecondary}
                            maxLength={MAX_QUICK_COMMAND_NAME_LENGTH}
                            returnKeyType="next"
                            style={styles.cardNameInput}
                        />
                        <View style={styles.cardDivider} />
                        <View style={styles.cardTextAreaWrap}>
                            <SheetTextInput
                                value={content}
                                onChangeText={(text) => {
                                    setContent(text);
                                    if (formError) setFormError(null);
                                }}
                                placeholder={action === 'terminal-command'
                                    ? t('quickCommands.contentPlaceholderTerminal')
                                    : t('quickCommands.contentPlaceholderPrompt')}
                                placeholderTextColor={theme.colors.textSecondary}
                                multiline
                                textAlignVertical="top"
                                maxLength={MAX_QUICK_COMMAND_CONTENT_LENGTH}
                                style={styles.cardTextArea}
                            />
                            <Text style={styles.charCounter}>
                                {content.length}/{MAX_QUICK_COMMAND_CONTENT_LENGTH}
                            </Text>
                        </View>
                    </View>

                    {/* Card 2: Scope, Action (manage mode only), Auto-submit */}
                    <View style={[styles.groupCard, { backgroundColor: controlFill }]}>
                        {showActionPicker && (
                            <>
                                <View style={styles.settingRow}>
                                    <Text style={styles.settingTitle}>{t('quickCommands.actionLabel')}</Text>
                                    <View style={styles.segTrack}>
                                        <Pressable
                                            onPress={() => setAction('agent-prompt')}
                                            style={[
                                                styles.segOption,
                                                action === 'agent-prompt' && styles.segOptionActive,
                                            ]}
                                        >
                                            <Text
                                                style={[
                                                    styles.segLabel,
                                                    action === 'agent-prompt' && styles.segLabelActive,
                                                ]}
                                                numberOfLines={1}
                                            >
                                                {t('quickCommands.actionPrompt')}
                                            </Text>
                                        </Pressable>
                                        <Pressable
                                            onPress={() => setAction('terminal-command')}
                                            style={[
                                                styles.segOption,
                                                action === 'terminal-command' && styles.segOptionActive,
                                            ]}
                                        >
                                            <Text
                                                style={[
                                                    styles.segLabel,
                                                    action === 'terminal-command' && styles.segLabelActive,
                                                ]}
                                                numberOfLines={1}
                                            >
                                                {t('quickCommands.actionTerminal')}
                                            </Text>
                                        </Pressable>
                                    </View>
                                </View>
                                <View style={styles.cardDivider} />
                            </>
                        )}

                        <View style={styles.settingRow}>
                            <Text style={styles.settingTitle}>{t('quickCommands.scopeLabel')}</Text>
                            <View style={styles.segTrack}>
                                <Pressable
                                    onPress={() => {
                                        setScope('global');
                                        setEditingRepoKey(false);
                                    }}
                                    style={[
                                        styles.segOption,
                                        scope === 'global' && styles.segOptionActive,
                                    ]}
                                >
                                    <Text
                                        style={[
                                            styles.segLabel,
                                            scope === 'global' && styles.segLabelActive,
                                        ]}
                                        numberOfLines={1}
                                    >
                                        {t('quickCommands.scopeGlobal')}
                                    </Text>
                                </Pressable>
                                <Pressable
                                    onPress={() => {
                                        setScope('repo');
                                        if (!customRepoKey && repoKey) setCustomRepoKey(repoKey);
                                    }}
                                    style={[
                                        styles.segOption,
                                        scope === 'repo' && styles.segOptionActive,
                                    ]}
                                >
                                    <Text
                                        style={[
                                            styles.segLabel,
                                            scope === 'repo' && styles.segLabelActive,
                                        ]}
                                        numberOfLines={1}
                                    >
                                        {t('quickCommands.scopeRepo')}
                                    </Text>
                                </Pressable>
                            </View>
                        </View>

                        {scope === 'repo' && !showRepoKeyInput && (
                            <Pressable
                                onPress={() => setEditingRepoKey(true)}
                                style={({ pressed }) => [styles.repoSummaryRow, pressed && styles.pressed]}
                            >
                                <View style={styles.repoChip}>
                                    <Ionicons name="folder-outline" size={13} color={theme.colors.textSecondary} />
                                    <Text style={styles.repoChipText} numberOfLines={1}>
                                        {activeRepoLabel}
                                    </Text>
                                </View>
                                <EditSquareIcon size={15} color={theme.colors.textLink} />
                            </Pressable>
                        )}

                        {showRepoKeyInput && (
                            <View style={styles.repoInputWrap}>
                                <SheetTextInput
                                    value={customRepoKey}
                                    onChangeText={(text) => {
                                        setCustomRepoKey(text);
                                        if (formError) setFormError(null);
                                    }}
                                    placeholder={repoKey || t('quickCommands.repoKeyPlaceholder')}
                                    placeholderTextColor={theme.colors.textSecondary}
                                    style={styles.repoInlineInput}
                                    autoCapitalize="none"
                                    autoCorrect={false}
                                />
                            </View>
                        )}

                        <View style={styles.cardDivider} />

                        <View style={styles.settingRow}>
                            <View style={styles.switchInfo}>
                                <Text style={styles.settingTitle}>{t('quickCommands.autoSubmitLabel')}</Text>
                                <Text style={styles.switchHint}>{t('quickCommands.autoSubmitHint')}</Text>
                            </View>
                            <Switch value={autoSubmit} onValueChange={setAutoSubmit} />
                        </View>
                    </View>

                    {formError && (
                        <Text style={styles.errorText}>{formError}</Text>
                    )}
                </View>
            )}
        </View>
    );

    return (
        <SheetContent maxHeight={maxSheetHeight} bottomPadding={bottomPadding}>
            {sheetInner}
        </SheetContent>
    );
});

export const QuickCommandsSheet = React.memo(({
    visible,
    mode,
    repoKey,
    repoKeys,
    onTrigger,
    onClose,
}: QuickCommandsSheetProps) => {
    const { height: windowHeight } = useWindowDimensions();
    const sheetRef = React.useRef<BottomSheetModal>(null);
    const presentedRef = React.useRef(false);
    const [openNonce, setOpenNonce] = React.useState(0);

    React.useEffect(() => {
        if (visible && !presentedRef.current) {
            presentedRef.current = true;
            Keyboard.dismiss();
            setOpenNonce((n) => n + 1);
            sheetRef.current?.present();
        } else if (!visible && presentedRef.current) {
            presentedRef.current = false;
            sheetRef.current?.dismiss();
        }
    }, [visible]);

    const handleDismiss = React.useCallback(() => {
        if (!presentedRef.current) return;
        presentedRef.current = false;
        onClose();
    }, [onClose]);

    const handleClosePress = React.useCallback(() => {
        sheetRef.current?.dismiss();
    }, []);

    const maxSheetHeight = Math.max(360, Math.round(windowHeight * 0.82));

    return (
        <AppBottomSheet
            ref={sheetRef}
            enableDynamicSizing
            maxDynamicContentSize={maxSheetHeight}
            onDismiss={handleDismiss}
        >
            <QuickCommandsSheetBody
                openNonce={openNonce}
                mode={mode}
                repoKey={repoKey}
                repoKeys={repoKeys}
                maxSheetHeight={maxSheetHeight}
                onTrigger={onTrigger}
                onRequestClose={handleClosePress}
            />
        </AppBottomSheet>
    );
});

const styles = StyleSheet.create((theme, runtime) => ({
    container: {
        paddingHorizontal: 16,
        paddingTop: 4,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        minHeight: 34,
        marginBottom: 12,
    },
    editHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        minHeight: 34,
        marginBottom: 14,
        position: 'relative',
    },
    editHeaderTitleOverlay: {
        position: 'absolute',
        left: 72,
        right: 72,
        top: 0,
        bottom: 0,
        alignItems: 'center',
        justifyContent: 'center',
    },
    editHeaderTitle: {
        textAlign: 'center',
        fontSize: 16,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    headerSaveBtn: {
        height: 32,
        paddingHorizontal: 14,
        borderRadius: 16,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.textLink,
    },
    headerSaveBtnMuted: {
        opacity: 0.45,
    },
    headerSaveBtnLabel: {
        fontSize: 13,
        color: '#FFFFFF',
        ...Typography.default('semiBold'),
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
    listContent: {
        gap: 14,
        paddingBottom: 4,
    },
    listContentEmpty: {
        flexGrow: 1,
        justifyContent: 'center',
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
        minHeight: 224,
        alignItems: 'center',
        justifyContent: 'center',
        paddingTop: 18,
        paddingBottom: 12,
        paddingHorizontal: 20,
        gap: 10,
    },
    emptyIconBadge: {
        width: 52,
        height: 52,
        borderRadius: 26,
        backgroundColor: runtime.themeName === 'dark'
            ? 'rgba(10, 132, 255, 0.16)'
            : 'rgba(0, 122, 255, 0.10)',
        alignItems: 'center',
        justifyContent: 'center',
        marginBottom: 2,
    },
    emptyTitle: {
        fontSize: 16,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    emptySubtitle: {
        fontSize: 13,
        lineHeight: 19,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        maxWidth: 280,
        marginBottom: 6,
        ...Typography.default(),
    },
    formContent: {
        gap: 14,
        paddingBottom: 2,
    },
    groupCard: {
        borderRadius: 14,
        overflow: 'hidden',
    },
    cardDivider: {
        height: Platform.OS === 'web' ? 1 : StyleSheet.hairlineWidth,
        backgroundColor: theme.colors.floatingOverlay.divider,
        marginHorizontal: 14,
    },
    cardNameInput: {
        paddingHorizontal: 14,
        paddingVertical: 13,
        fontSize: 15,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    cardTextAreaWrap: {
        paddingHorizontal: 14,
        paddingTop: 11,
        paddingBottom: 9,
        gap: 4,
    },
    cardTextArea: {
        minHeight: 96,
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.text,
        ...Typography.default(),
    },
    charCounter: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        textAlign: 'right',
        ...Typography.default(),
    },
    settingRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        paddingHorizontal: 14,
        paddingVertical: 11,
        minHeight: 48,
    },
    settingTitle: {
        fontSize: 14,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    segTrack: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: runtime.themeName === 'dark'
            ? 'rgba(0, 0, 0, 0.28)'
            : 'rgba(118, 118, 128, 0.14)',
        borderRadius: 9,
        padding: 2,
        gap: 2,
    },
    segOption: {
        paddingHorizontal: 11,
        paddingVertical: 5,
        borderRadius: 7,
        alignItems: 'center',
        justifyContent: 'center',
    },
    segOptionActive: {
        backgroundColor: runtime.themeName === 'dark'
            ? 'rgba(255, 255, 255, 0.20)'
            : '#FFFFFF',
        shadowColor: '#000',
        shadowOpacity: runtime.themeName === 'dark' ? 0.3 : 0.12,
        shadowRadius: 3,
        shadowOffset: { width: 0, height: 1 },
        elevation: 1,
    },
    segLabel: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    segLabelActive: {
        color: theme.colors.text,
    },
    repoSummaryRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
        height: 44,
        paddingHorizontal: 14,
        paddingBottom: 12,
    },
    repoChip: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        height: 32,
        flexShrink: 1,
        backgroundColor: runtime.themeName === 'dark'
            ? 'rgba(0, 0, 0, 0.24)'
            : 'rgba(118, 118, 128, 0.10)',
        paddingHorizontal: 10,
        borderRadius: 9,
    },
    repoChipText: {
        fontSize: 12,
        color: theme.colors.text,
        flexShrink: 1,
        ...Typography.default(),
    },
    repoInputWrap: {
        height: 44,
        justifyContent: 'center',
        paddingHorizontal: 14,
        paddingBottom: 12,
    },
    repoInlineInput: {
        height: 32,
        backgroundColor: runtime.themeName === 'dark'
            ? 'rgba(0, 0, 0, 0.24)'
            : 'rgba(118, 118, 128, 0.10)',
        borderRadius: 9,
        paddingHorizontal: 10,
        paddingVertical: 0,
        fontSize: 12,
        color: theme.colors.text,
        ...Typography.default(),
    },
    switchInfo: {
        flex: 1,
        gap: 2,
    },
    switchHint: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    errorText: {
        fontSize: 12,
        color: theme.colors.status.error,
        paddingHorizontal: 4,
        ...Typography.default(),
    },
    primaryBtn: {
        backgroundColor: theme.colors.textLink,
        borderRadius: 20,
        paddingHorizontal: 20,
        paddingVertical: 11,
        alignItems: 'center',
        justifyContent: 'center',
    },
    primaryBtnText: {
        fontSize: 14,
        color: '#FFFFFF',
        ...Typography.default('semiBold'),
    },
    pressed: {
        opacity: 0.72,
    },
}));
