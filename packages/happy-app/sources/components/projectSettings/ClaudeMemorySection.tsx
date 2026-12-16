import * as React from 'react';
import { ActivityIndicator, Pressable, Text, TextInput, View, type StyleProp, type ViewStyle } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import {
    CLAUDE_MEMORY_TYPES,
    type ClaudeMemoryType,
    type ProjectClaudeMemoriesSnapshot,
    type ProjectClaudeMemoryFile,
    type ProjectConfigMutateAction,
} from 'happy-wire';
import { ItemGroup } from '@/components/ItemGroup';
import { Typography } from '@/constants/Typography';
import { Modal } from '@/modal';
import { showToast } from '@/components/Toast';
import {
    extractMemoryPreview,
    shouldShowMemoryFilename,
    slugifyMemoryFilename,
} from '@/utils/projectSettings';
import { EmptySectionContent } from './shared';
import { t } from '@/text';

export interface ClaudeMemorySectionProps {
    snapshot: ProjectClaudeMemoriesSnapshot;
    mutating: boolean;
    onMutate: (action: ProjectConfigMutateAction) => Promise<boolean>;
    addFormOpen: boolean;
    onAddFormOpenChange: (open: boolean) => void;
    firstGroupHeaderStyle?: StyleProp<ViewStyle>;
}

const ORDERED_MEMORY_TYPES: readonly ClaudeMemoryType[] = [
    'feedback',
    'project',
    'user',
    'reference',
];

function memoryTypeLabel(type: string | undefined): string {
    switch (type) {
        case 'feedback':
            return t('projectSettings.memory.typeFeedback');
        case 'project':
            return t('projectSettings.memory.typeProject');
        case 'user':
            return t('projectSettings.memory.typeUser');
        case 'reference':
            return t('projectSettings.memory.typeReference');
        default:
            return type || '';
    }
}

export const ClaudeMemorySection = React.memo<ClaudeMemorySectionProps>(({
    snapshot,
    mutating,
    onMutate,
    addFormOpen,
    onAddFormOpenChange,
    firstGroupHeaderStyle,
}) => {
    const { theme } = useUnistyles();

    const [selectedType, setSelectedType] = React.useState<ClaudeMemoryType>('feedback');
    const [newTitle, setNewTitle] = React.useState('');
    const [newContent, setNewContent] = React.useState('');
    const [adding, setAdding] = React.useState(false);

    const [expandedFilename, setExpandedFilename] = React.useState<string | null>(null);
    const [draftContent, setDraftContent] = React.useState('');
    const [savingFilename, setSavingFilename] = React.useState<string | null>(null);

    const ratio = snapshot.indexLineLimit > 0
        ? Math.min(1, snapshot.indexLineCount / snapshot.indexLineLimit)
        : 0;
    const isCritical = ratio >= 0.95;
    const isWarning = ratio >= 0.8 && !isCritical;
    const barColor = isCritical
        ? theme.colors.warningCritical
        : isWarning
            ? theme.colors.box.warning.text
            : theme.colors.textLink;

    const existingFilenames = React.useMemo(
        () => snapshot.files.map((file) => file.filename),
        [snapshot.files],
    );

    const canQuickAdd = !mutating && !adding && newContent.trim().length > 0;

    const handleCancelAdd = React.useCallback(() => {
        setNewTitle('');
        setNewContent('');
        onAddFormOpenChange(false);
    }, [onAddFormOpenChange]);

    const handleQuickAdd = React.useCallback(async () => {
        const trimmedContent = newContent.trim();
        if (!trimmedContent || adding || mutating) return;

        const trimmedTitle = newTitle.trim();
        const derivedName = trimmedTitle || trimmedContent.split('\n')[0].replace(/^#+\s*/, '').slice(0, 60).trim();
        const filename = slugifyMemoryFilename(derivedName || selectedType, selectedType, existingFilenames);

        setAdding(true);
        try {
            const ok = await onMutate({
                type: 'claudeMemoryAdd',
                filename,
                name: derivedName || undefined,
                description: trimmedTitle ? trimmedContent.split('\n')[0].slice(0, 100) : undefined,
                memoryType: selectedType,
                content: trimmedContent,
            });
            if (ok) {
                setNewTitle('');
                setNewContent('');
                onAddFormOpenChange(false);
                showToast(t('projectSettings.memory.addedToast'));
            }
        } finally {
            setAdding(false);
        }
    }, [newContent, newTitle, selectedType, existingFilenames, adding, mutating, onMutate, onAddFormOpenChange]);

    const handleToggleExpand = React.useCallback((file: ProjectClaudeMemoryFile) => {
        if (expandedFilename === file.filename) {
            setExpandedFilename(null);
            setDraftContent('');
            return;
        }
        setExpandedFilename(file.filename);
        setDraftContent(file.content);
    }, [expandedFilename]);

    const handleSaveFile = React.useCallback(async (file: ProjectClaudeMemoryFile) => {
        if (mutating || savingFilename || file.truncated) return;
        setSavingFilename(file.filename);
        try {
            const ok = await onMutate({
                type: 'claudeMemoryUpdate',
                filename: file.filename,
                content: draftContent,
            });
            if (ok) {
                setExpandedFilename(null);
                showToast(t('projectSettings.savedToast'));
            }
        } finally {
            setSavingFilename(null);
        }
    }, [mutating, savingFilename, draftContent, onMutate]);

    const handleForgetFile = React.useCallback(async (file: ProjectClaudeMemoryFile) => {
        if (mutating || file.isIndex) return;
        const confirmed = await Modal.confirm(
            t('projectSettings.memory.forgetConfirmTitle'),
            t('projectSettings.memory.forgetConfirmMessage', { name: file.title || file.filename }),
            {
                cancelText: t('common.cancel'),
                confirmText: t('projectSettings.memory.forgetConfirmAction'),
                destructive: true,
            },
        );
        if (!confirmed) return;

        const ok = await onMutate({
            type: 'claudeMemoryDelete',
            filename: file.filename,
        });
        if (ok) {
            if (expandedFilename === file.filename) {
                setExpandedFilename(null);
            }
            showToast(t('projectSettings.memory.forgotToast'));
        }
    }, [mutating, expandedFilename, onMutate]);

    return (
        <>
            {/* On-demand Quick-Add Form (opened via header '+' button) */}
            {addFormOpen ? (
                <ItemGroup
                    title={t('projectSettings.memory.quickAddTitle')}
                    headerStyle={firstGroupHeaderStyle}
                    headerAction={{
                        label: t('common.cancel'),
                        onPress: handleCancelAdd,
                    }}
                >
                    <View style={styles.block}>
                        <View style={styles.pillRow}>
                            {ORDERED_MEMORY_TYPES.filter((type) => CLAUDE_MEMORY_TYPES.includes(type)).map((type) => {
                                const active = selectedType === type;
                                return (
                                    <Pressable
                                        key={type}
                                        onPress={() => setSelectedType(type)}
                                        style={[styles.typePill, active && styles.typePillActive]}
                                    >
                                        <Text style={[styles.typePillText, active && styles.typePillTextActive]}>
                                            {memoryTypeLabel(type)}
                                        </Text>
                                    </Pressable>
                                );
                            })}
                        </View>

                        <TextInput
                            value={newTitle}
                            onChangeText={setNewTitle}
                            placeholder={t('projectSettings.memory.titlePlaceholder')}
                            placeholderTextColor={theme.colors.input.placeholder}
                            style={styles.input}
                        />
                        <TextInput
                            value={newContent}
                            onChangeText={setNewContent}
                            placeholder={t('projectSettings.memory.contentPlaceholder')}
                            placeholderTextColor={theme.colors.input.placeholder}
                            multiline
                            textAlignVertical="top"
                            style={[styles.input, styles.multilineInput]}
                        />
                        <View style={styles.addActionRow}>
                            <Pressable
                                onPress={handleCancelAdd}
                                style={({ pressed }) => [styles.secondaryBtn, pressed && styles.btnPressed]}
                            >
                                <Text style={styles.secondaryBtnText}>{t('common.cancel')}</Text>
                            </Pressable>
                            <Pressable
                                onPress={handleQuickAdd}
                                disabled={!canQuickAdd}
                                style={({ pressed }) => [
                                    styles.primaryBtn,
                                    !canQuickAdd && styles.primaryBtnDisabled,
                                    pressed && canQuickAdd && styles.btnPressed,
                                ]}
                            >
                                {adding ? (
                                    <ActivityIndicator size="small" color={theme.colors.button.primary.tint} />
                                ) : (
                                    <Ionicons name="add" size={16} color={theme.colors.button.primary.tint} />
                                )}
                                <Text style={styles.primaryBtnText}>{t('projectSettings.memory.addButton')}</Text>
                            </Pressable>
                        </View>
                    </View>
                </ItemGroup>
            ) : null}

            {/* Memory List with compact MEMORY.md index usage header */}
            <ItemGroup
                title={
                    snapshot.files.length > 0
                        ? `${t('projectSettings.memory.sectionTitle')} (${snapshot.files.length})`
                        : t('projectSettings.memory.sectionTitle')
                }
                headerStyle={!addFormOpen ? firstGroupHeaderStyle : undefined}
                footer={t('projectSettings.memory.sectionFooter')}
            >
                {/* Compact MEMORY.md index bar */}
                <View style={[styles.usageBlock, styles.rowBorder]}>
                    <View style={styles.usageHeader}>
                        <Text style={styles.usageLabel}>
                            {t('projectSettings.memory.indexUsage', {
                                current: snapshot.indexLineCount,
                                limit: snapshot.indexLineLimit,
                            })}
                        </Text>
                        {(isWarning || isCritical) ? (
                            <Text style={[styles.usageHint, { color: barColor }]}>
                                {t('projectSettings.memory.indexNearLimit')}
                            </Text>
                        ) : null}
                    </View>
                    <View style={styles.progressTrack}>
                        <View
                            style={[
                                styles.progressFill,
                                {
                                    width: `${Math.round(ratio * 100)}%`,
                                    backgroundColor: barColor,
                                },
                            ]}
                        />
                    </View>
                </View>

                {snapshot.files.length === 0 ? (
                    <EmptySectionContent
                        title={t('projectSettings.memory.emptyTitle')}
                        description={t('projectSettings.memory.emptyDesc')}
                    />
                ) : (
                    snapshot.files.map((file, idx) => {
                        const isLast = idx === snapshot.files.length - 1;
                        const isExpanded = expandedFilename === file.filename;
                        const isSaving = savingFilename === file.filename;
                        const hasChanges = isExpanded && draftContent !== file.content;
                        const displayTitle = file.title || file.filename;
                        const showFilename = shouldShowMemoryFilename(displayTitle, file.filename, {
                            isIndex: file.isIndex,
                            memoryType: file.type,
                        });
                        const previewText = extractMemoryPreview(file.description, file.content, displayTitle);

                        return (
                            <View key={file.filename} style={[!isLast && styles.rowBorder]}>
                                <Pressable
                                    onPress={() => handleToggleExpand(file)}
                                    style={({ pressed }) => [styles.fileHeaderRow, pressed && styles.rowPressed]}
                                >
                                    <View style={styles.fileMain}>
                                        {/* Line 1: Title + optional distinct filename + badges */}
                                        <View style={styles.fileTitleRow}>
                                            <Text style={styles.fileTitle} numberOfLines={1}>
                                                {displayTitle}
                                            </Text>
                                            {showFilename ? (
                                                <Text
                                                    style={styles.fileFilenameInline}
                                                    numberOfLines={1}
                                                    ellipsizeMode="middle"
                                                >
                                                    {file.filename}
                                                </Text>
                                            ) : null}
                                            {file.isIndex ? (
                                                <View style={[styles.badge, styles.badgeAccent]}>
                                                    <Text style={[styles.badgeText, styles.badgeAccentText]}>
                                                        {t('projectSettings.memory.indexBadge')}
                                                    </Text>
                                                </View>
                                            ) : null}
                                            {file.type ? (
                                                <View style={styles.badge}>
                                                    <Text style={styles.badgeText}>
                                                        {memoryTypeLabel(file.type)}
                                                    </Text>
                                                </View>
                                            ) : null}
                                            {file.truncated ? (
                                                <View style={[styles.badge, styles.badgeWarn]}>
                                                    <Text style={[styles.badgeText, styles.badgeWarnText]}>
                                                        {t('projectSettings.memory.truncatedBadge')}
                                                    </Text>
                                                </View>
                                            ) : null}
                                        </View>

                                        {/* Line 2: Dedicated description / content preview */}
                                        {previewText ? (
                                            <Text style={styles.filePreview} numberOfLines={2}>
                                                {previewText}
                                            </Text>
                                        ) : null}
                                    </View>

                                    <View style={styles.fileActions}>
                                        {!file.isIndex ? (
                                            <Pressable
                                                onPress={() => handleForgetFile(file)}
                                                disabled={mutating}
                                                hitSlop={8}
                                                accessibilityRole="button"
                                                accessibilityLabel={t('projectSettings.memory.forgetButton')}
                                                style={({ pressed }) => [styles.iconActionBtn, pressed && styles.btnPressed]}
                                            >
                                                <Ionicons name="trash-outline" size={17} color={theme.colors.deleteAction} />
                                            </Pressable>
                                        ) : null}
                                        <Ionicons
                                            name={isExpanded ? 'chevron-up' : 'chevron-down'}
                                            size={17}
                                            color={theme.colors.groupped.chevron}
                                        />
                                    </View>
                                </Pressable>

                                {isExpanded ? (
                                    <View style={styles.editorBox}>
                                        {file.truncated ? (
                                            <Text style={styles.truncatedWarnText}>
                                                {t('projectSettings.memory.truncatedWarning')}
                                            </Text>
                                        ) : null}
                                        <TextInput
                                            value={draftContent}
                                            onChangeText={setDraftContent}
                                            editable={!file.truncated && !isSaving}
                                            multiline
                                            textAlignVertical="top"
                                            style={styles.codeEditor}
                                        />
                                        <View style={styles.editorFooter}>
                                            <Pressable
                                                onPress={() => setExpandedFilename(null)}
                                                style={({ pressed }) => [styles.secondaryBtn, pressed && styles.btnPressed]}
                                            >
                                                <Text style={styles.secondaryBtnText}>{t('common.cancel')}</Text>
                                            </Pressable>
                                            {!file.truncated ? (
                                                <Pressable
                                                    onPress={() => handleSaveFile(file)}
                                                    disabled={!hasChanges || isSaving || mutating}
                                                    style={({ pressed }) => [
                                                        styles.primaryBtn,
                                                        (!hasChanges || isSaving || mutating) && styles.primaryBtnDisabled,
                                                        pressed && hasChanges && styles.btnPressed,
                                                    ]}
                                                >
                                                    {isSaving ? (
                                                        <ActivityIndicator size="small" color={theme.colors.button.primary.tint} />
                                                    ) : null}
                                                    <Text style={styles.primaryBtnText}>{t('common.save')}</Text>
                                                </Pressable>
                                            ) : null}
                                        </View>
                                    </View>
                                ) : null}
                            </View>
                        );
                    })
                )}
            </ItemGroup>
        </>
    );
});

const styles = StyleSheet.create((theme) => ({
    block: {
        paddingHorizontal: 16,
        paddingVertical: 14,
        gap: 10,
    },
    usageBlock: {
        paddingHorizontal: 16,
        paddingVertical: 11,
        gap: 7,
    },
    rowBorder: {
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    usageHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    usageLabel: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        ...Typography.mono('semiBold'),
    },
    usageHint: {
        fontSize: 12,
        ...Typography.default('semiBold'),
    },
    progressTrack: {
        height: 4,
        borderRadius: 2,
        backgroundColor: theme.colors.input.background,
        overflow: 'hidden',
    },
    progressFill: {
        height: '100%',
        borderRadius: 2,
    },
    pillRow: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 6,
    },
    typePill: {
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 8,
        backgroundColor: theme.colors.input.background,
    },
    typePillActive: {
        backgroundColor: theme.colors.button.primary.background,
    },
    typePillText: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    typePillTextActive: {
        color: theme.colors.button.primary.tint,
    },
    input: {
        backgroundColor: theme.colors.input.background,
        color: theme.colors.input.text,
        borderRadius: 9,
        paddingHorizontal: 12,
        paddingVertical: 9,
        fontSize: 14,
        ...Typography.default(),
    },
    multilineInput: {
        minHeight: 84,
    },
    addActionRow: {
        flexDirection: 'row',
        justifyContent: 'flex-end',
        gap: 8,
    },
    primaryBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 5,
        backgroundColor: theme.colors.button.primary.background,
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 9,
    },
    primaryBtnDisabled: {
        backgroundColor: theme.colors.button.primary.disabled,
    },
    primaryBtnText: {
        fontSize: 13.5,
        color: theme.colors.button.primary.tint,
        ...Typography.default('semiBold'),
    },
    secondaryBtn: {
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 9,
        backgroundColor: theme.colors.input.background,
    },
    secondaryBtnText: {
        fontSize: 13.5,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    btnPressed: {
        opacity: 0.7,
    },
    fileHeaderRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        paddingVertical: 12,
        gap: 10,
    },
    rowPressed: {
        backgroundColor: theme.colors.surfacePressedOverlay,
    },
    fileMain: {
        flex: 1,
        minWidth: 0,
        gap: 4,
    },
    fileTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 6,
    },
    fileTitle: {
        fontSize: 15,
        color: theme.colors.text,
        flexShrink: 1,
        ...Typography.default('semiBold'),
    },
    fileFilenameInline: {
        fontSize: 11.5,
        color: theme.colors.textSecondary,
        flexShrink: 1,
        maxWidth: 160,
        ...Typography.mono(),
    },
    filePreview: {
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    badge: {
        paddingHorizontal: 6,
        paddingVertical: 1.5,
        borderRadius: 5,
        backgroundColor: theme.colors.input.background,
    },
    badgeText: {
        fontSize: 10.5,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    badgeAccent: {
        backgroundColor: 'rgba(0, 122, 255, 0.12)',
    },
    badgeAccentText: {
        color: theme.colors.textLink,
    },
    badgeWarn: {
        backgroundColor: theme.colors.box.warning.background,
    },
    badgeWarnText: {
        color: theme.colors.box.warning.text,
    },
    fileActions: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    iconActionBtn: {
        width: 30,
        height: 30,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
    },
    editorBox: {
        paddingHorizontal: 16,
        paddingBottom: 14,
        gap: 10,
    },
    truncatedWarnText: {
        fontSize: 12,
        color: theme.colors.box.warning.text,
        ...Typography.default(),
    },
    codeEditor: {
        backgroundColor: theme.colors.input.background,
        color: theme.colors.input.text,
        borderRadius: 9,
        paddingHorizontal: 12,
        paddingVertical: 10,
        minHeight: 150,
        maxHeight: 340,
        fontSize: 13,
        lineHeight: 19,
        ...Typography.mono(),
    },
    editorFooter: {
        flexDirection: 'row',
        justifyContent: 'flex-end',
        gap: 8,
    },
}));
