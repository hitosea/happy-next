import * as React from 'react';
import { ActivityIndicator, Pressable, Text, TextInput, View, type StyleProp, type ViewStyle } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import type { ProjectAgent, ProjectConfigMutateAction, ProjectInstructionFile } from 'happy-wire';
import { ItemGroup } from '@/components/ItemGroup';
import { Typography } from '@/constants/Typography';
import { showToast } from '@/components/Toast';
import { filterCreatableInstructionFiles } from '@/utils/projectSettings';
import { EmptySectionContent, formatAgentsInline } from './shared';
import { t } from '@/text';

export interface ProjectInstructionsSectionProps {
    files: readonly ProjectInstructionFile[];
    projectName: string;
    mutating: boolean;
    onMutate: (action: ProjectConfigMutateAction) => Promise<boolean>;
    installedAgents: ReadonlySet<ProjectAgent> | null;
    createPickerOpen: boolean;
    onCreatePickerOpenChange: (open: boolean) => void;
    firstGroupHeaderStyle?: StyleProp<ViewStyle>;
}

function buildStarterContent(projectName: string): string {
    return `# ${projectName}\n\n`;
}

export const ProjectInstructionsSection = React.memo<ProjectInstructionsSectionProps>(({
    files,
    projectName,
    mutating,
    onMutate,
    installedAgents,
    createPickerOpen,
    onCreatePickerOpenChange,
    firstGroupHeaderStyle,
}) => {
    const { theme } = useUnistyles();

    const [expandedPath, setExpandedPath] = React.useState<string | null>(null);
    const [draftContent, setDraftContent] = React.useState('');
    const [savingPath, setSavingPath] = React.useState<string | null>(null);

    const existingFiles = React.useMemo(
        () => files.filter((file) => file.exists),
        [files],
    );
    const creatableFiles = React.useMemo(
        () => filterCreatableInstructionFiles(files, installedAgents),
        [files, installedAgents],
    );

    const handleToggleExisting = React.useCallback((file: ProjectInstructionFile) => {
        if (file.symlinkTo !== undefined) {
            return;
        }
        if (expandedPath === file.relativePath) {
            setExpandedPath(null);
            setDraftContent('');
            return;
        }
        setExpandedPath(file.relativePath);
        setDraftContent(file.content ?? '');
    }, [expandedPath]);

    const handleSave = React.useCallback(async (file: ProjectInstructionFile) => {
        if (mutating || savingPath || file.truncated || file.symlinkTo !== undefined) return;
        setSavingPath(file.relativePath);
        try {
            const ok = await onMutate({
                type: 'instructionSave',
                relativePath: file.relativePath,
                content: draftContent,
            });
            if (ok) {
                setExpandedPath(null);
                showToast(t('projectSettings.savedToast'));
            }
        } finally {
            setSavingPath(null);
        }
    }, [mutating, savingPath, draftContent, onMutate]);

    const handleCreateFile = React.useCallback(async (file: ProjectInstructionFile) => {
        if (mutating || savingPath) return;
        const starter = buildStarterContent(projectName);
        setSavingPath(file.relativePath);
        try {
            const ok = await onMutate({
                type: 'instructionSave',
                relativePath: file.relativePath,
                content: starter,
            });
            if (ok) {
                onCreatePickerOpenChange(false);
                setExpandedPath(file.relativePath);
                setDraftContent(starter);
                showToast(t('projectSettings.instructions.createdAndOpenedToast', { file: file.relativePath }));
            }
        } finally {
            setSavingPath(null);
        }
    }, [mutating, savingPath, projectName, onMutate, onCreatePickerOpenChange]);

    return (
        <>
            {/* On-demand template picker opened via header '+' button */}
            {createPickerOpen && creatableFiles.length > 0 ? (
                <ItemGroup
                    title={t('projectSettings.instructions.addFileTitle')}
                    headerStyle={firstGroupHeaderStyle}
                    headerAction={{
                        label: t('common.cancel'),
                        onPress: () => onCreatePickerOpenChange(false),
                    }}
                >
                    {creatableFiles.map((file, idx) => {
                        const isLast = idx === creatableFiles.length - 1;
                        const isSaving = savingPath === file.relativePath;
                        return (
                            <View key={file.relativePath} style={[styles.row, !isLast && styles.rowBorder]}>
                                <View style={styles.rowMain}>
                                    <View style={styles.titleLine}>
                                        <Ionicons name="document-outline" size={16} color={theme.colors.textSecondary} />
                                        <Text style={styles.fileName} numberOfLines={1}>
                                            {file.relativePath}
                                        </Text>
                                    </View>
                                    <Text style={styles.agentsInline} numberOfLines={1}>
                                        {formatAgentsInline(file.agents)}
                                    </Text>
                                </View>
                                <Pressable
                                    onPress={() => handleCreateFile(file)}
                                    disabled={mutating || isSaving}
                                    style={({ pressed }) => [
                                        styles.createBtn,
                                        (mutating || isSaving) && styles.btnDisabled,
                                        pressed && styles.btnPressed,
                                    ]}
                                >
                                    {isSaving ? (
                                        <ActivityIndicator size="small" color={theme.colors.text} />
                                    ) : (
                                        <Ionicons name="add" size={15} color={theme.colors.text} />
                                    )}
                                    <Text style={styles.createBtnText}>
                                        {t('projectSettings.instructions.createButton')}
                                    </Text>
                                </Pressable>
                            </View>
                        );
                    })}
                </ItemGroup>
            ) : null}

            {/* Main list: existing instruction & rule files only */}
            <ItemGroup
                title={
                    existingFiles.length > 0
                        ? `${t('projectSettings.instructions.sectionTitle')} (${existingFiles.length})`
                        : t('projectSettings.instructions.sectionTitle')
                }
                headerStyle={!(createPickerOpen && creatableFiles.length > 0) ? firstGroupHeaderStyle : undefined}
                footer={t('projectSettings.instructions.sectionFooter')}
            >
                {existingFiles.length === 0 ? (
                    <EmptySectionContent
                        title={t('projectSettings.instructions.emptyActiveTitle')}
                        description={
                            creatableFiles.length > 0
                                ? t('projectSettings.instructions.emptyActiveDesc')
                                : t('projectSettings.instructions.noFiles')
                        }
                    />
                ) : (
                    existingFiles.map((file, idx) => {
                        const isLast = idx === existingFiles.length - 1;
                        const isSymlink = file.symlinkTo !== undefined;
                        const isExpanded = expandedPath === file.relativePath && !isSymlink;
                        const isSaving = savingPath === file.relativePath;
                        const hasChanges = isExpanded && draftContent !== (file.content ?? '');

                        return (
                            <View key={file.relativePath} style={[!isLast && styles.rowBorder]}>
                                <Pressable
                                    onPress={isSymlink ? undefined : () => handleToggleExisting(file)}
                                    disabled={isSymlink}
                                    style={({ pressed }) => [
                                        styles.row,
                                        !isSymlink && pressed && styles.rowPressed,
                                    ]}
                                >
                                    <View style={styles.rowMain}>
                                        <View style={styles.titleLine}>
                                            <Ionicons
                                                name={isSymlink ? 'link-outline' : 'document-text-outline'}
                                                size={16}
                                                color={isSymlink ? theme.colors.textSecondary : theme.colors.textLink}
                                            />
                                            <Text style={styles.fileName} numberOfLines={1}>
                                                {file.relativePath}
                                            </Text>
                                            {isSymlink ? (
                                                <View style={styles.symlinkBadge}>
                                                    <Text style={styles.symlinkBadgeText} numberOfLines={1}>
                                                        {t('projectSettings.instructions.symlinkBadge', {
                                                            target: file.symlinkTo || '',
                                                        })}
                                                    </Text>
                                                </View>
                                            ) : null}
                                        </View>

                                        <Text style={styles.agentsInline} numberOfLines={1}>
                                            {formatAgentsInline(file.agents)}
                                        </Text>

                                        {isSymlink ? (
                                            <Text style={styles.symlinkHint}>
                                                {t('projectSettings.instructions.symlinkHint')}
                                            </Text>
                                        ) : null}
                                    </View>

                                    {!isSymlink ? (
                                        <Ionicons
                                            name={isExpanded ? 'chevron-up' : 'chevron-down'}
                                            size={17}
                                            color={theme.colors.groupped.chevron}
                                        />
                                    ) : null}
                                </Pressable>

                                {isExpanded ? (
                                    <View style={styles.editorBox}>
                                        {file.truncated ? (
                                            <Text style={styles.truncatedWarnText}>
                                                {t('projectSettings.instructions.truncatedWarning')}
                                            </Text>
                                        ) : null}
                                        <TextInput
                                            value={draftContent}
                                            onChangeText={setDraftContent}
                                            editable={!file.truncated && !isSaving}
                                            multiline
                                            textAlignVertical="top"
                                            placeholder={t('projectSettings.instructions.emptyContentPlaceholder')}
                                            placeholderTextColor={theme.colors.input.placeholder}
                                            style={styles.codeEditor}
                                        />
                                        <View style={styles.editorFooter}>
                                            <Pressable
                                                onPress={() => setExpandedPath(null)}
                                                style={({ pressed }) => [styles.secondaryBtn, pressed && styles.btnPressed]}
                                            >
                                                <Text style={styles.secondaryBtnText}>{t('common.cancel')}</Text>
                                            </Pressable>
                                            {!file.truncated ? (
                                                <Pressable
                                                    onPress={() => handleSave(file)}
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
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        paddingVertical: 12,
        gap: 10,
    },
    rowBorder: {
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    rowPressed: {
        backgroundColor: theme.colors.surfacePressedOverlay,
    },
    rowMain: {
        flex: 1,
        minWidth: 0,
        gap: 4,
    },
    titleLine: {
        flexDirection: 'row',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 6,
    },
    fileName: {
        fontSize: 14,
        color: theme.colors.text,
        flexShrink: 1,
        ...Typography.mono('semiBold'),
    },
    agentsInline: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    symlinkBadge: {
        paddingHorizontal: 6,
        paddingVertical: 1.5,
        borderRadius: 5,
        backgroundColor: 'rgba(0, 122, 255, 0.12)',
        maxWidth: 220,
    },
    symlinkBadgeText: {
        fontSize: 11,
        color: theme.colors.textLink,
        ...Typography.mono('semiBold'),
    },
    symlinkHint: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    createBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        backgroundColor: theme.colors.input.background,
    },
    createBtnText: {
        fontSize: 12.5,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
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
        minHeight: 160,
        maxHeight: 360,
        fontSize: 13,
        lineHeight: 19,
        ...Typography.mono(),
    },
    editorFooter: {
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
    btnDisabled: {
        opacity: 0.5,
    },
}));
