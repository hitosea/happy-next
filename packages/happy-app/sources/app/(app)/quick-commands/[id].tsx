import * as React from 'react';
import { KeyboardAvoidingView, Platform, Pressable, Text, TextInput, View } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons, Octicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { Switch } from '@/components/Switch';
import { Typography } from '@/constants/Typography';
import { Modal } from '@/modal';
import { useSettingMutable } from '@/sync/storage';
import { t } from '@/text';
import { isRunningOnMac } from '@/utils/platform';
import {
    MAX_QUICK_COMMAND_CONTENT_LENGTH,
    MAX_QUICK_COMMAND_NAME_LENGTH,
    MAX_QUICK_COMMANDS,
    removeQuickCommand,
    upsertQuickCommand,
    type QuickCommandAction,
    type QuickCommandScope,
    type QuickCommandValidationError,
} from '@/utils/quickCommands';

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

export default React.memo(function QuickCommandEditScreen() {
    const { id } = useLocalSearchParams<{ id?: string }>();
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const router = useRouter();
    const useNativeKeyboardInsets = Platform.OS === 'ios' && !isRunningOnMac();
    const [quickCommands, setQuickCommands] = useSettingMutable('quickCommands');

    const isNew = !id || id === 'new';
    const existing = React.useMemo(
        () => (isNew ? undefined : quickCommands.find((cmd) => cmd.id === id)),
        [isNew, quickCommands, id],
    );

    const [name, setName] = React.useState(existing?.name ?? '');
    const [content, setContent] = React.useState(existing?.content ?? '');
    const [action, setAction] = React.useState<QuickCommandAction>(existing?.action ?? 'agent-prompt');
    const [scope, setScope] = React.useState<QuickCommandScope>(existing?.scope ?? 'global');
    const [repoKey, setRepoKey] = React.useState(existing?.repoKey ?? '');
    const [autoSubmit, setAutoSubmit] = React.useState(
        existing ? (existing.autoSubmit ?? existing.action === 'terminal-command') : false,
    );
    const [formError, setFormError] = React.useState<string | null>(null);

    const canSave = name.trim().length > 0 && content.trim().length > 0 && (scope === 'global' || repoKey.trim().length > 0);

    const handleSave = React.useCallback(() => {
        const result = upsertQuickCommand(quickCommands, {
            id: existing?.id,
            name,
            scope,
            repoKey: scope === 'repo' ? repoKey.trim() : undefined,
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
        router.back();
    }, [quickCommands, existing?.id, name, scope, repoKey, action, content, autoSubmit, setQuickCommands, router]);

    const handleDelete = React.useCallback(async () => {
        if (!existing) return;
        const confirmed = await Modal.confirm(
            t('quickCommands.deleteTitle'),
            t('quickCommands.deleteConfirm', { name: existing.name }),
            { confirmText: t('common.delete'), cancelText: t('common.cancel'), destructive: true },
        );
        if (!confirmed) return;
        setQuickCommands(removeQuickCommand(quickCommands, existing.id));
        router.back();
    }, [existing, quickCommands, setQuickCommands, router]);

    return (
        <>
            <Stack.Screen
                options={{
                    headerTitle: isNew ? t('quickCommands.newTitle') : t('quickCommands.editTitle'),
                    headerRight: () => (
                        <Pressable
                            onPress={handleSave}
                            hitSlop={10}
                            accessibilityRole="button"
                            accessibilityLabel={t('common.save')}
                            style={({ pressed }) => [
                                styles.headerSaveButton,
                                !canSave && styles.headerSaveButtonMuted,
                                pressed && styles.pressed,
                            ]}
                        >
                            <Text style={styles.headerSaveText}>{t('common.save')}</Text>
                        </Pressable>
                    ),
                }}
            />

            <KeyboardAvoidingView
                enabled={!useNativeKeyboardInsets}
                style={styles.keyboardAvoidingView}
                behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
            >
                <ItemList
                    style={{ flex: 1 }}
                    keyboardShouldPersistTaps="handled"
                    automaticallyAdjustKeyboardInsets={useNativeKeyboardInsets}
                >
                    {/* Name & Content */}
                    <ItemGroup footer={formError ?? undefined}>
                        <View style={styles.inputRow}>
                            <TextInput
                                value={name}
                                onChangeText={(text) => {
                                    setName(text);
                                    if (formError) setFormError(null);
                                }}
                                placeholder={t('quickCommands.namePlaceholder')}
                                placeholderTextColor={theme.colors.textSecondary}
                                maxLength={MAX_QUICK_COMMAND_NAME_LENGTH}
                                returnKeyType="next"
                                style={styles.nameInput}
                            />
                        </View>
                        <View style={styles.divider} />
                        <View style={styles.textAreaRow}>
                            <TextInput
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
                                style={styles.contentInput}
                            />
                            <Text style={styles.charCounter}>
                                {content.length}/{MAX_QUICK_COMMAND_CONTENT_LENGTH}
                            </Text>
                        </View>
                    </ItemGroup>

                    {/* Action Type */}
                    <ItemGroup title={t('quickCommands.actionLabel')}>
                        <Item
                            title={t('quickCommands.actionPrompt')}
                            icon={<Octicons name="zap" size={20} color="#FF9500" />}
                            rightElement={action === 'agent-prompt' ? (
                                <Ionicons name="checkmark" size={20} color={theme.colors.textLink} />
                            ) : null}
                            showChevron={false}
                            onPress={() => setAction('agent-prompt')}
                        />
                        <Item
                            title={t('quickCommands.actionTerminal')}
                            icon={<Octicons name="terminal" size={20} color={theme.colors.textSecondary} />}
                            rightElement={action === 'terminal-command' ? (
                                <Ionicons name="checkmark" size={20} color={theme.colors.textLink} />
                            ) : null}
                            showChevron={false}
                            onPress={() => setAction('terminal-command')}
                        />
                    </ItemGroup>

                    {/* Scope */}
                    <ItemGroup title={t('quickCommands.scopeLabel')}>
                        <Item
                            title={t('quickCommands.scopeGlobal')}
                            rightElement={scope === 'global' ? (
                                <Ionicons name="checkmark" size={20} color={theme.colors.textLink} />
                            ) : null}
                            showChevron={false}
                            onPress={() => setScope('global')}
                        />
                        <Item
                            title={t('quickCommands.scopeRepo')}
                            rightElement={scope === 'repo' ? (
                                <Ionicons name="checkmark" size={20} color={theme.colors.textLink} />
                            ) : null}
                            showChevron={false}
                            onPress={() => setScope('repo')}
                        />
                        {scope === 'repo' && (
                            <View style={styles.repoRow}>
                                <TextInput
                                    value={repoKey}
                                    onChangeText={(text) => {
                                        setRepoKey(text);
                                        if (formError) setFormError(null);
                                    }}
                                    placeholder={t('quickCommands.repoKeyPlaceholder')}
                                    placeholderTextColor={theme.colors.textSecondary}
                                    autoCapitalize="none"
                                    autoCorrect={false}
                                    style={styles.repoInput}
                                />
                            </View>
                        )}
                    </ItemGroup>

                    {/* Behavior */}
                    <ItemGroup>
                        <Item
                            title={t('quickCommands.autoSubmitLabel')}
                            subtitle={t('quickCommands.autoSubmitHint')}
                            rightElement={
                                <Switch value={autoSubmit} onValueChange={setAutoSubmit} />
                            }
                            showChevron={false}
                        />
                    </ItemGroup>

                    {/* Danger zone (edit only) */}
                    {existing && (
                        <ItemGroup>
                            <Item
                                title={t('quickCommands.deleteTitle')}
                                icon={<Ionicons name="trash-outline" size={22} color={theme.colors.textDestructive} />}
                                destructive
                                showChevron={false}
                                onPress={() => void handleDelete()}
                            />
                        </ItemGroup>
                    )}
                </ItemList>
            </KeyboardAvoidingView>
        </>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    keyboardAvoidingView: {
        flex: 1,
    },
    headerSaveButton: {
        paddingHorizontal: 10,
        paddingVertical: 6,
        alignItems: 'center',
        justifyContent: 'center',
    },
    headerSaveButtonMuted: {
        opacity: 0.45,
    },
    headerSaveText: {
        fontSize: 16,
        color: theme.colors.textLink,
        ...Typography.default('semiBold'),
    },
    inputRow: {
        paddingHorizontal: 16,
        paddingVertical: 12,
    },
    nameInput: {
        fontSize: 16,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    divider: {
        height: Platform.select({ ios: 0.33, default: 0.5 }),
        backgroundColor: theme.colors.divider,
        marginLeft: 16,
    },
    textAreaRow: {
        paddingHorizontal: 16,
        paddingTop: 12,
        paddingBottom: 10,
        gap: 6,
    },
    contentInput: {
        minHeight: 112,
        fontSize: 15,
        lineHeight: 22,
        color: theme.colors.text,
        ...Typography.default(),
    },
    charCounter: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        textAlign: 'right',
        ...Typography.default(),
    },
    repoRow: {
        paddingHorizontal: 16,
        paddingVertical: 12,
    },
    repoInput: {
        fontSize: 15,
        color: theme.colors.text,
        ...Typography.default(),
    },
    pressed: {
        opacity: 0.65,
    },
}));
