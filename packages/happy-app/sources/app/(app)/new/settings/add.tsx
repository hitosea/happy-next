import * as React from 'react';
import {
    KeyboardAvoidingView,
    Platform,
    Pressable,
    Text,
    TextInput,
    View,
} from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { ItemList } from '@/components/ItemList';
import { ItemGroup } from '@/components/ItemGroup';
import { layout } from '@/components/layout';
import { showToast } from '@/components/Toast';
import { Typography } from '@/constants/Typography';
import { useSetting } from '@/sync/storage';
import { sync } from '@/sync/sync';
import type { CustomMcpServer } from '@/sync/settings';
import {
    CURATED_MCP_TEMPLATES,
    parseMcpJsonConfig,
    type CuratedMcpTemplate,
} from '@/sync/mcp/sessionMcp';
import { toggleNewSessionCustomMcp } from '@/sync/mcp/newSessionMcpDraft';
import { t, type TranslationKey } from '@/text';

type AddTab = 'curated' | 'custom';
type CustomMode = 'http' | 'stdio' | 'json';

const JSON_IMPORT_PLACEHOLDER = `{
  "mcpServers": {
    "example": {
      "command": "npx",
      "args": ["-y", "example-mcp"]
    }
  }
}`;

function splitCommandArgs(raw: string): string[] {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    const args: string[] = [];
    let current = '';
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i];
        if (quote) {
            if (ch === quote) {
                quote = null;
            } else {
                current += ch;
            }
        } else if (ch === '"' || ch === "'") {
            quote = ch;
        } else if (/\s/.test(ch)) {
            if (current.length > 0) {
                args.push(current);
                current = '';
            }
        } else {
            current += ch;
        }
    }
    if (current.length > 0) args.push(current);
    return args;
}

function isValidHttpUrl(value: string): boolean {
    try {
        const parsed = new URL(value.trim());
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
        return false;
    }
}

export default React.memo(function AddSessionMcpScreen() {
    const { theme } = useUnistyles();
    const router = useRouter();
    const customMcpServers = useSetting('customMcpServers');

    const [addTab, setAddTab] = React.useState<AddTab>('curated');
    const [configuringTemplate, setConfiguringTemplate] = React.useState<CuratedMcpTemplate | null>(null);
    const [templateFieldValues, setTemplateFieldValues] = React.useState<Record<string, string>>({});
    const [formError, setFormError] = React.useState<string | null>(null);

    // Custom MCP form state
    const [customMode, setCustomMode] = React.useState<CustomMode>('http');
    const [jsonText, setJsonText] = React.useState('');
    const [customName, setCustomName] = React.useState('');
    const [customUrl, setCustomUrl] = React.useState('');
    const [customHeaderKey, setCustomHeaderKey] = React.useState('Authorization');
    const [customHeaderVal, setCustomHeaderVal] = React.useState('');
    const [customCommand, setCustomCommand] = React.useState('npx');
    const [customArgs, setCustomArgs] = React.useState('');
    const [customEnvKey, setCustomEnvKey] = React.useState('');
    const [customEnvVal, setCustomEnvVal] = React.useState('');

    const existingNames = React.useMemo(
        () => customMcpServers.map((s) => s.name),
        [customMcpServers],
    );

    const jsonParseResult = React.useMemo(
        () => parseMcpJsonConfig(jsonText, existingNames),
        [jsonText, existingNames],
    );

    const readyJsonServers = React.useMemo(
        () => jsonParseResult.items
            .filter((item): item is typeof item & { server: CustomMcpServer } => item.status === 'ready' && !!item.server)
            .map((item) => item.server),
        [jsonParseResult.items],
    );

    const commitNewServer = React.useCallback((created: CustomMcpServer, displayName: string) => {
        sync.applySettings({ customMcpServers: [...customMcpServers, created] });
        toggleNewSessionCustomMcp(created.id, true);
        showToast(t('sessionMcp.addedToast', { name: displayName }));
        router.back();
    }, [customMcpServers, router]);

    const handleImportJson = React.useCallback(() => {
        if (readyJsonServers.length === 0) {
            if (jsonParseResult.error === 'invalid_json') {
                setFormError(t('sessionMcp.jsonErrorInvalid'));
            } else if (jsonParseResult.error === 'no_servers' || jsonParseResult.error === 'empty') {
                setFormError(t('sessionMcp.jsonErrorEmpty'));
            } else {
                setFormError(t('sessionMcp.jsonErrorNoReady'));
            }
            return;
        }

        sync.applySettings({
            customMcpServers: [...customMcpServers, ...readyJsonServers],
        });
        for (const srv of readyJsonServers) {
            toggleNewSessionCustomMcp(srv.id, true);
        }
        if (readyJsonServers.length === 1) {
            showToast(t('sessionMcp.addedToast', { name: readyJsonServers[0].label || readyJsonServers[0].name }));
        } else {
            showToast(t('sessionMcp.jsonImportedToast', { count: readyJsonServers.length }));
        }
        router.back();
    }, [readyJsonServers, jsonParseResult.error, customMcpServers, router]);

    const handleSelectTemplate = React.useCallback((template: CuratedMcpTemplate) => {
        const alreadyExists = customMcpServers.some(
            (s) => s.id === template.id || s.name.toLowerCase() === template.name.toLowerCase(),
        );
        if (alreadyExists) {
            showToast(t('sessionMcp.errorDuplicateName'));
            return;
        }
        if (template.zeroConfig) {
            const created: CustomMcpServer = {
                id: template.id,
                name: template.name,
                label: template.label,
                description: t(template.descriptionKey as TranslationKey),
                transport: template.transport,
                ...(template.url ? { url: template.url } : {}),
                ...(template.command ? { command: template.command } : {}),
                ...(template.args ? { args: [...template.args] } : {}),
                source: 'curated',
            };
            commitNewServer(created, template.label);
            return;
        }
        setConfiguringTemplate(template);
        const initialValues: Record<string, string> = {};
        for (const field of template.fields) {
            if (field.defaultValue) {
                initialValues[field.key] = field.defaultValue;
            }
        }
        setTemplateFieldValues(initialValues);
        setFormError(null);
    }, [customMcpServers, commitNewServer]);

    const handleConfirmTemplate = React.useCallback(() => {
        if (!configuringTemplate) return;
        const headers: Record<string, string> = {};
        const env: Record<string, string> = {};
        const extraArgs: string[] = [];

        for (const field of configuringTemplate.fields) {
            const raw = (templateFieldValues[field.key] ?? '').trim();
            const resolvedRaw = raw || field.defaultValue?.trim() || '';
            if (!resolvedRaw) {
                if (field.optional) continue;
                setFormError(t('sessionMcp.errorFieldRequired'));
                return;
            }
            const value = field.prefix && !resolvedRaw.toLowerCase().startsWith(field.prefix.toLowerCase())
                ? `${field.prefix}${resolvedRaw}`
                : resolvedRaw;
            if (field.target === 'header') {
                headers[field.key] = value;
            } else if (field.target === 'arg') {
                extraArgs.push(value);
            } else {
                env[field.key] = value;
            }
        }

        const mergedArgs = [...(configuringTemplate.args ?? []), ...extraArgs];

        const created: CustomMcpServer = {
            id: configuringTemplate.id,
            name: configuringTemplate.name,
            label: configuringTemplate.label,
            description: t(configuringTemplate.descriptionKey as TranslationKey),
            transport: configuringTemplate.transport,
            ...(configuringTemplate.url ? { url: configuringTemplate.url } : {}),
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
            ...(configuringTemplate.command ? { command: configuringTemplate.command } : {}),
            ...(mergedArgs.length > 0 ? { args: mergedArgs } : {}),
            ...(Object.keys(env).length > 0 ? { env } : {}),
            source: 'curated',
        };
        commitNewServer(created, configuringTemplate.label);
    }, [configuringTemplate, templateFieldValues, commitNewServer]);

    const handleSaveCustomMcp = React.useCallback(() => {
        const normalizedName = customName.trim();
        if (!normalizedName) {
            setFormError(t('sessionMcp.errorNameRequired'));
            return;
        }
        if (normalizedName.toLowerCase() === 'happy') {
            setFormError(t('sessionMcp.errorReservedName'));
            return;
        }
        if (customMcpServers.some((s) => s.name.toLowerCase() === normalizedName.toLowerCase())) {
            setFormError(t('sessionMcp.errorDuplicateName'));
            return;
        }

        if (customMode === 'http') {
            const trimmedUrl = customUrl.trim();
            if (!isValidHttpUrl(trimmedUrl)) {
                setFormError(t('sessionMcp.errorUrlRequired'));
                return;
            }
            const headers: Record<string, string> = {};
            if (customHeaderKey.trim() && customHeaderVal.trim()) {
                headers[customHeaderKey.trim()] = customHeaderVal.trim();
            }
            const created: CustomMcpServer = {
                id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                name: normalizedName,
                label: normalizedName,
                transport: 'http',
                url: trimmedUrl,
                ...(Object.keys(headers).length > 0 ? { headers } : {}),
                source: 'custom',
            };
            commitNewServer(created, normalizedName);
            return;
        }

        const trimmedCmd = customCommand.trim();
        if (!trimmedCmd) {
            setFormError(t('sessionMcp.errorCommandRequired'));
            return;
        }
        const parsedArgs = splitCommandArgs(customArgs);
        const env: Record<string, string> = {};
        if (customEnvKey.trim() && customEnvVal.trim()) {
            env[customEnvKey.trim()] = customEnvVal.trim();
        }
        const created: CustomMcpServer = {
            id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            name: normalizedName,
            label: normalizedName,
            transport: 'stdio',
            command: trimmedCmd,
            ...(parsedArgs.length > 0 ? { args: parsedArgs } : {}),
            ...(Object.keys(env).length > 0 ? { env } : {}),
            source: 'custom',
        };
        commitNewServer(created, normalizedName);
    }, [
        customName,
        customMode,
        customUrl,
        customHeaderKey,
        customHeaderVal,
        customCommand,
        customArgs,
        customEnvKey,
        customEnvVal,
        customMcpServers,
        commitNewServer,
    ]);

    const zeroConfigTemplates = React.useMemo(
        () => CURATED_MCP_TEMPLATES.filter((tpl) => tpl.zeroConfig),
        [],
    );
    const configRequiredTemplates = React.useMemo(
        () => CURATED_MCP_TEMPLATES.filter((tpl) => !tpl.zeroConfig),
        [],
    );

    const renderTemplateRow = React.useCallback((tpl: CuratedMcpTemplate, isLast: boolean) => {
        const isStdio = tpl.transport === 'stdio';
        const alreadyAdded = customMcpServers.some(
            (s) => s.id === tpl.id || s.name.toLowerCase() === tpl.name.toLowerCase(),
        );
        return (
            <View
                key={tpl.id}
                style={[styles.row, !isLast && styles.rowBorder]}
            >
                <View style={styles.rowLeft}>
                    <View
                        style={[
                            styles.iconBox,
                            isStdio ? styles.iconBoxStdio : styles.iconBoxHttp,
                        ]}
                    >
                        <Ionicons
                            name={isStdio ? 'terminal-outline' : 'globe-outline'}
                            size={17}
                            color={isStdio ? '#7C3AED' : theme.colors.textLink}
                        />
                    </View>
                    <View style={styles.rowTextWrap}>
                        <View style={styles.titleLine}>
                            <Text style={styles.rowTitle}>{tpl.label}</Text>
                            <View style={[styles.tagPill, isStdio ? styles.tagStdio : styles.tagHttp]}>
                                <Text style={[styles.tagText, isStdio ? styles.tagStdioText : styles.tagHttpText]}>
                                    {tpl.transport.toUpperCase()}
                                </Text>
                            </View>
                        </View>
                        <Text style={styles.rowDesc}>
                            {t(tpl.descriptionKey as TranslationKey)}
                        </Text>
                    </View>
                </View>
                <Pressable
                    disabled={alreadyAdded}
                    onPress={() => handleSelectTemplate(tpl)}
                    style={[styles.actionPill, alreadyAdded && styles.actionPillDone]}
                >
                    <Text style={[styles.actionPillText, alreadyAdded && styles.actionPillDoneText]}>
                        {alreadyAdded
                            ? t('sessionMcp.addedTag')
                            : tpl.zeroConfig
                                ? t('sessionMcp.quickAdd')
                                : t('sessionMcp.configure')}
                    </Text>
                </Pressable>
            </View>
        );
    }, [customMcpServers, handleSelectTemplate, theme.colors.textLink]);

    return (
        <>
            <Stack.Screen
                options={{
                    headerShown: true,
                    headerTitle: configuringTemplate
                        ? t('sessionMcp.configureTitle', { name: configuringTemplate.label })
                        : t('sessionMcp.addMcp'),
                }}
            />
            <KeyboardAvoidingView
                style={styles.container}
                behavior={Platform.OS === 'ios' ? 'padding' : undefined}
            >
                <ItemList keyboardShouldPersistTaps="handled">
                    {configuringTemplate ? (
                        <ItemGroup>
                            <View style={styles.formBody}>
                                <View style={styles.configTopRow}>
                                    <View style={styles.titleLine}>
                                        <Text style={styles.rowTitle}>{configuringTemplate.label}</Text>
                                        <View
                                            style={[
                                                styles.tagPill,
                                                configuringTemplate.transport === 'stdio' ? styles.tagStdio : styles.tagHttp,
                                            ]}
                                        >
                                            <Text
                                                style={[
                                                    styles.tagText,
                                                    configuringTemplate.transport === 'stdio' ? styles.tagStdioText : styles.tagHttpText,
                                                ]}
                                            >
                                                {configuringTemplate.transport.toUpperCase()}
                                            </Text>
                                        </View>
                                    </View>
                                    <Pressable
                                        onPress={() => {
                                            setConfiguringTemplate(null);
                                            setFormError(null);
                                        }}
                                        hitSlop={8}
                                    >
                                        <Text style={styles.cancelLink}>{t('common.cancel')}</Text>
                                    </Pressable>
                                </View>
                                <Text style={styles.rowDesc}>
                                    {t(configuringTemplate.descriptionKey as TranslationKey)}
                                </Text>

                                <View style={styles.noticeBox}>
                                    <Text style={styles.noticeText}>
                                        {configuringTemplate.transport === 'http'
                                            ? t('sessionMcp.securityNoticeHttp', { url: configuringTemplate.url || '' })
                                            : t('sessionMcp.securityNoticeStdio', {
                                                command: [configuringTemplate.command, ...(configuringTemplate.args ?? [])]
                                                    .filter(Boolean)
                                                    .join(' '),
                                            })}
                                    </Text>
                                </View>

                                {configuringTemplate.fields.map((field) => (
                                    <View key={field.key} style={styles.field}>
                                        <Text style={styles.fieldLabel}>
                                            {t(field.labelKey as TranslationKey)}
                                        </Text>
                                        <TextInput
                                            style={[styles.input, styles.monoInput]}
                                            value={templateFieldValues[field.key] ?? ''}
                                            onChangeText={(v) => {
                                                setTemplateFieldValues((prev) => ({ ...prev, [field.key]: v }));
                                                setFormError(null);
                                            }}
                                            placeholder={field.placeholder}
                                            placeholderTextColor={theme.colors.textSecondary}
                                            autoCapitalize="none"
                                            autoCorrect={false}
                                            secureTextEntry={field.secret}
                                        />
                                    </View>
                                ))}

                                {formError && <Text style={styles.errorText}>{formError}</Text>}

                                <Pressable onPress={handleConfirmTemplate} style={styles.primaryBtn}>
                                    <Text style={styles.primaryBtnText}>{t('sessionMcp.confirmAddAndEnable')}</Text>
                                </Pressable>
                            </View>
                        </ItemGroup>
                    ) : (
                        <>
                            {/* Segmented tabs: Curated | Custom */}
                            <View style={styles.tabWrapper}>
                                <View style={styles.tabInner}>
                                    <View style={styles.segmentedBar}>
                                        <Pressable
                                            onPress={() => {
                                                setAddTab('curated');
                                                setFormError(null);
                                            }}
                                            style={[styles.segTab, addTab === 'curated' && styles.segTabActive]}
                                        >
                                            <Text style={[styles.segTabText, addTab === 'curated' && styles.segTabTextActive]}>
                                                {t('sessionMcp.tabCurated')}
                                            </Text>
                                        </Pressable>
                                        <Pressable
                                            onPress={() => {
                                                setAddTab('custom');
                                                setFormError(null);
                                            }}
                                            style={[styles.segTab, addTab === 'custom' && styles.segTabActive]}
                                        >
                                            <Text style={[styles.segTabText, addTab === 'custom' && styles.segTabTextActive]}>
                                                {t('sessionMcp.tabCustom')}
                                            </Text>
                                        </Pressable>
                                    </View>
                                </View>
                            </View>

                            {addTab === 'curated' ? (
                                <>
                                    <ItemGroup title={t('sessionMcp.curatedZeroConfigGroup')}>
                                        {zeroConfigTemplates.map((tpl, idx) =>
                                            renderTemplateRow(tpl, idx === zeroConfigTemplates.length - 1),
                                        )}
                                    </ItemGroup>
                                    <ItemGroup title={t('sessionMcp.curatedConfigRequiredGroup')}>
                                        {configRequiredTemplates.map((tpl, idx) =>
                                            renderTemplateRow(tpl, idx === configRequiredTemplates.length - 1),
                                        )}
                                    </ItemGroup>
                                </>
                            ) : (
                                <ItemGroup>
                                    <View style={styles.formBody}>
                                        <View style={styles.field}>
                                            <Text style={styles.fieldLabel}>{t('sessionMcp.customModeLabel')}</Text>
                                            <View style={styles.segmentedBar}>
                                                <Pressable
                                                    onPress={() => {
                                                        setCustomMode('http');
                                                        setFormError(null);
                                                    }}
                                                    style={[styles.segTab, customMode === 'http' && styles.segTabActive]}
                                                >
                                                    <Text style={[styles.segTabText, customMode === 'http' && styles.segTabTextActive]}>
                                                        {t('sessionMcp.customModeHttp')}
                                                    </Text>
                                                </Pressable>
                                                <Pressable
                                                    onPress={() => {
                                                        setCustomMode('stdio');
                                                        setFormError(null);
                                                    }}
                                                    style={[styles.segTab, customMode === 'stdio' && styles.segTabActive]}
                                                >
                                                    <Text style={[styles.segTabText, customMode === 'stdio' && styles.segTabTextActive]}>
                                                        {t('sessionMcp.customModeStdio')}
                                                    </Text>
                                                </Pressable>
                                                <Pressable
                                                    onPress={() => {
                                                        setCustomMode('json');
                                                        setFormError(null);
                                                    }}
                                                    style={[styles.segTab, customMode === 'json' && styles.segTabActive]}
                                                >
                                                    <Text style={[styles.segTabText, customMode === 'json' && styles.segTabTextActive]}>
                                                        {t('sessionMcp.customModeJson')}
                                                    </Text>
                                                </Pressable>
                                            </View>
                                        </View>

                                        {customMode === 'json' ? (
                                            <>
                                                <View style={styles.field}>
                                                    <View style={styles.configTopRow}>
                                                        <Text style={styles.fieldLabel}>{t('sessionMcp.jsonInputLabel')}</Text>
                                                        {jsonText.length > 0 && (
                                                            <Pressable
                                                                onPress={() => {
                                                                    setJsonText('');
                                                                    setFormError(null);
                                                                }}
                                                                hitSlop={8}
                                                            >
                                                                <Text style={styles.cancelLink}>{t('sessionMcp.jsonClear')}</Text>
                                                            </Pressable>
                                                        )}
                                                    </View>
                                                    <TextInput
                                                        style={[styles.input, styles.monoInput, styles.jsonTextarea]}
                                                        value={jsonText}
                                                        onChangeText={(v) => {
                                                            setJsonText(v);
                                                            setFormError(null);
                                                        }}
                                                        placeholder={JSON_IMPORT_PLACEHOLDER}
                                                        placeholderTextColor={theme.colors.textSecondary}
                                                        autoCapitalize="none"
                                                        autoCorrect={false}
                                                        multiline
                                                        textAlignVertical="top"
                                                    />
                                                    <Text style={styles.rowDesc}>{t('sessionMcp.jsonInputHint')}</Text>
                                                </View>

                                                {jsonParseResult.error === 'invalid_json' && (
                                                    <Text style={styles.errorText}>{t('sessionMcp.jsonErrorInvalid')}</Text>
                                                )}
                                                {jsonParseResult.error === 'no_servers' && (
                                                    <Text style={styles.errorText}>{t('sessionMcp.jsonErrorEmpty')}</Text>
                                                )}

                                                {jsonParseResult.items.length > 0 && (
                                                    <View style={styles.previewList}>
                                                        {jsonParseResult.items.map((item, idx) => {
                                                            const isLast = idx === jsonParseResult.items.length - 1;
                                                            const isStdio = item.transport === 'stdio';
                                                            const statusLabel = item.status === 'ready'
                                                                ? t('sessionMcp.jsonStatusReady')
                                                                : item.status === 'duplicate'
                                                                    ? t('sessionMcp.jsonStatusDuplicate')
                                                                    : item.status === 'reserved'
                                                                        ? t('sessionMcp.jsonStatusReserved')
                                                                        : t('sessionMcp.jsonStatusInvalid');
                                                            const statusStyle = item.status === 'ready'
                                                                ? styles.tagSuccess
                                                                : item.status === 'duplicate'
                                                                    ? styles.tagWarning
                                                                    : styles.tagDanger;
                                                            const statusTextStyle = item.status === 'ready'
                                                                ? styles.tagSuccessText
                                                                : item.status === 'duplicate'
                                                                    ? styles.tagWarningText
                                                                    : styles.tagDangerText;

                                                            const extraMetaParts: string[] = [];
                                                            if (item.headersCount > 0) {
                                                                extraMetaParts.push(`${item.headersCount} Header${item.headersCount > 1 ? 's' : ''}`);
                                                            }
                                                            if (item.envCount > 0) {
                                                                extraMetaParts.push(`${item.envCount} Env`);
                                                            }

                                                            return (
                                                                <View
                                                                    key={`${item.name}-${idx}`}
                                                                    style={[styles.previewRow, !isLast && styles.rowBorder]}
                                                                >
                                                                    <View style={styles.titleLine}>
                                                                        <Text style={styles.rowTitle} numberOfLines={1}>
                                                                            {item.name}
                                                                        </Text>
                                                                        {item.transport && (
                                                                            <View style={[styles.tagPill, isStdio ? styles.tagStdio : styles.tagHttp]}>
                                                                                <Text style={[styles.tagText, isStdio ? styles.tagStdioText : styles.tagHttpText]}>
                                                                                    {item.transport.toUpperCase()}
                                                                                </Text>
                                                                            </View>
                                                                        )}
                                                                        <View style={[styles.tagPill, statusStyle]}>
                                                                            <Text style={[styles.tagText, statusTextStyle]}>
                                                                                {statusLabel}
                                                                            </Text>
                                                                        </View>
                                                                    </View>
                                                                    {(item.summary || extraMetaParts.length > 0) && (
                                                                        <Text style={styles.previewSub} numberOfLines={2}>
                                                                            {[item.summary, extraMetaParts.join(' · ')].filter(Boolean).join(' · ')}
                                                                        </Text>
                                                                    )}
                                                                </View>
                                                            );
                                                        })}
                                                    </View>
                                                )}

                                                {formError && <Text style={styles.errorText}>{formError}</Text>}

                                                <Pressable
                                                    onPress={handleImportJson}
                                                    style={[
                                                        styles.primaryBtn,
                                                        readyJsonServers.length === 0 && styles.primaryBtnDisabled,
                                                    ]}
                                                >
                                                    <Text style={styles.primaryBtnText}>
                                                        {readyJsonServers.length > 0
                                                            ? t('sessionMcp.jsonImportActionCount', { count: readyJsonServers.length })
                                                            : t('sessionMcp.jsonImportAction')}
                                                    </Text>
                                                </Pressable>
                                            </>
                                        ) : (
                                            <>
                                                <View style={styles.field}>
                                                    <Text style={styles.fieldLabel}>{t('sessionMcp.nameLabel')}</Text>
                                                    <TextInput
                                                        style={styles.input}
                                                        value={customName}
                                                        onChangeText={(v) => {
                                                            setCustomName(v);
                                                            setFormError(null);
                                                        }}
                                                        placeholder={t('sessionMcp.namePlaceholder')}
                                                        placeholderTextColor={theme.colors.textSecondary}
                                                        autoCapitalize="none"
                                                        autoCorrect={false}
                                                    />
                                                </View>

                                                {customMode === 'http' ? (
                                                    <>
                                                        <View style={styles.field}>
                                                            <Text style={styles.fieldLabel}>{t('sessionMcp.urlLabel')}</Text>
                                                            <TextInput
                                                                style={[styles.input, styles.monoInput]}
                                                                value={customUrl}
                                                                onChangeText={(v) => {
                                                                    setCustomUrl(v);
                                                                    setFormError(null);
                                                                }}
                                                                placeholder="https://example.com/mcp"
                                                                placeholderTextColor={theme.colors.textSecondary}
                                                                autoCapitalize="none"
                                                                autoCorrect={false}
                                                                keyboardType="url"
                                                            />
                                                        </View>
                                                        <View style={styles.field}>
                                                            <Text style={styles.fieldLabel}>{t('sessionMcp.headerLabel')}</Text>
                                                            <View style={styles.kvRow}>
                                                                <TextInput
                                                                    style={[styles.input, styles.monoInput, { flex: 0.85 }]}
                                                                    value={customHeaderKey}
                                                                    onChangeText={setCustomHeaderKey}
                                                                    placeholder="Authorization"
                                                                    placeholderTextColor={theme.colors.textSecondary}
                                                                    autoCapitalize="none"
                                                                    autoCorrect={false}
                                                                />
                                                                <TextInput
                                                                    style={[styles.input, styles.monoInput, { flex: 1.15 }]}
                                                                    value={customHeaderVal}
                                                                    onChangeText={setCustomHeaderVal}
                                                                    placeholder="Bearer ..."
                                                                    placeholderTextColor={theme.colors.textSecondary}
                                                                    autoCapitalize="none"
                                                                    autoCorrect={false}
                                                                    secureTextEntry
                                                                />
                                                            </View>
                                                        </View>
                                                    </>
                                                ) : (
                                                    <>
                                                        <View style={styles.field}>
                                                            <Text style={styles.fieldLabel}>{t('sessionMcp.commandLabel')}</Text>
                                                            <TextInput
                                                                style={[styles.input, styles.monoInput]}
                                                                value={customCommand}
                                                                onChangeText={(v) => {
                                                                    setCustomCommand(v);
                                                                    setFormError(null);
                                                                }}
                                                                placeholder="npx / uvx / node"
                                                                placeholderTextColor={theme.colors.textSecondary}
                                                                autoCapitalize="none"
                                                                autoCorrect={false}
                                                            />
                                                        </View>
                                                        <View style={styles.field}>
                                                            <Text style={styles.fieldLabel}>{t('sessionMcp.argsLabel')}</Text>
                                                            <TextInput
                                                                style={[styles.input, styles.monoInput]}
                                                                value={customArgs}
                                                                onChangeText={setCustomArgs}
                                                                placeholder="-y @modelcontextprotocol/server-memory"
                                                                placeholderTextColor={theme.colors.textSecondary}
                                                                autoCapitalize="none"
                                                                autoCorrect={false}
                                                            />
                                                        </View>
                                                        <View style={styles.field}>
                                                            <Text style={styles.fieldLabel}>{t('sessionMcp.envLabel')}</Text>
                                                            <View style={styles.kvRow}>
                                                                <TextInput
                                                                    style={[styles.input, styles.monoInput, { flex: 0.9 }]}
                                                                    value={customEnvKey}
                                                                    onChangeText={setCustomEnvKey}
                                                                    placeholder="API_KEY"
                                                                    placeholderTextColor={theme.colors.textSecondary}
                                                                    autoCapitalize="none"
                                                                    autoCorrect={false}
                                                                />
                                                                <TextInput
                                                                    style={[styles.input, styles.monoInput, { flex: 1.1 }]}
                                                                    value={customEnvVal}
                                                                    onChangeText={setCustomEnvVal}
                                                                    placeholder="sk-..."
                                                                    placeholderTextColor={theme.colors.textSecondary}
                                                                    autoCapitalize="none"
                                                                    autoCorrect={false}
                                                                    secureTextEntry
                                                                />
                                                            </View>
                                                        </View>
                                                    </>
                                                )}

                                                {formError && <Text style={styles.errorText}>{formError}</Text>}

                                                <Pressable onPress={handleSaveCustomMcp} style={styles.primaryBtn}>
                                                    <Text style={styles.primaryBtnText}>{t('sessionMcp.saveAndEnable')}</Text>
                                                </Pressable>
                                            </>
                                        )}
                                    </View>
                                </ItemGroup>
                            )}
                        </>
                    )}
                </ItemList>
            </KeyboardAvoidingView>
        </>
    );
});

const styles = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
        backgroundColor: theme.colors.groupped.background,
    },
    tabWrapper: {
        alignItems: 'center',
        paddingTop: 16,
    },
    tabInner: {
        width: '100%',
        maxWidth: layout.maxWidth,
        paddingHorizontal: Platform.select({ ios: 16, default: 16 }),
    },
    segmentedBar: {
        flexDirection: 'row',
        backgroundColor: theme.colors.floatingOverlay.segmentedBackground,
        padding: 3,
        borderRadius: 10,
        gap: 2,
    },
    segTab: {
        flex: 1,
        paddingVertical: 7,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
    },
    segTabActive: {
        backgroundColor: theme.colors.floatingOverlay.segmentedSelected,
    },
    segTabText: {
        fontSize: 13.5,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    segTabTextActive: {
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        paddingVertical: 13,
        gap: 12,
    },
    rowBorder: {
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    rowLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        flex: 1,
        minWidth: 0,
    },
    rowTextWrap: {
        flex: 1,
        minWidth: 0,
    },
    titleLine: {
        flexDirection: 'row',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 6,
    },
    rowTitle: {
        fontSize: 15,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    rowDesc: {
        fontSize: 12.5,
        lineHeight: 17,
        color: theme.colors.textSecondary,
        marginTop: 2,
        ...Typography.default(),
    },
    iconBox: {
        width: 34,
        height: 34,
        borderRadius: 9,
        backgroundColor: theme.colors.input.background,
        alignItems: 'center',
        justifyContent: 'center',
    },
    iconBoxHttp: {
        backgroundColor: 'rgba(0, 122, 255, 0.10)',
    },
    iconBoxStdio: {
        backgroundColor: 'rgba(124, 58, 237, 0.12)',
    },
    tagPill: {
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 5,
    },
    tagText: {
        fontSize: 10.5,
        ...Typography.default('semiBold'),
    },
    tagSuccess: {
        backgroundColor: 'rgba(52, 199, 89, 0.14)',
    },
    tagSuccessText: {
        color: theme.colors.success,
    },
    tagWarning: {
        backgroundColor: 'rgba(255, 149, 0, 0.14)',
    },
    tagWarningText: {
        color: theme.colors.box.warning.text,
    },
    tagDanger: {
        backgroundColor: 'rgba(255, 59, 48, 0.14)',
    },
    tagDangerText: {
        color: theme.colors.textDestructive,
    },
    tagHttp: {
        backgroundColor: 'rgba(0, 122, 255, 0.12)',
    },
    tagHttpText: {
        color: theme.colors.textLink,
    },
    tagStdio: {
        backgroundColor: 'rgba(124, 58, 237, 0.12)',
    },
    tagStdioText: {
        color: '#7C3AED',
    },
    actionPill: {
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 8,
        backgroundColor: 'rgba(0, 122, 255, 0.12)',
    },
    actionPillText: {
        fontSize: 13,
        color: theme.colors.textLink,
        ...Typography.default('semiBold'),
    },
    actionPillDone: {
        backgroundColor: 'rgba(52, 199, 89, 0.14)',
    },
    actionPillDoneText: {
        color: theme.colors.success,
    },
    formBody: {
        padding: 16,
        gap: 14,
    },
    configTopRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    cancelLink: {
        fontSize: 14,
        color: theme.colors.textLink,
        ...Typography.default('semiBold'),
    },
    field: {
        gap: 6,
    },
    fieldLabel: {
        fontSize: 12.5,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    input: {
        backgroundColor: theme.colors.input.background,
        color: theme.colors.input.text,
        borderRadius: 10,
        paddingHorizontal: 12,
        paddingVertical: Platform.select({ ios: 10, default: 8 }),
        fontSize: 14.5,
        ...Typography.default(),
    },
    monoInput: {
        fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }),
        fontSize: 13,
    },
    jsonTextarea: {
        minHeight: 168,
        paddingVertical: 10,
        lineHeight: 19,
    },
    previewList: {
        borderRadius: 10,
        backgroundColor: theme.colors.input.background,
        overflow: 'hidden',
    },
    previewRow: {
        paddingHorizontal: 12,
        paddingVertical: 10,
    },
    previewSub: {
        fontSize: 12,
        lineHeight: 16,
        color: theme.colors.textSecondary,
        marginTop: 3,
        fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }),
    },
    kvRow: {
        flexDirection: 'row',
        gap: 8,
    },
    noticeBox: {
        backgroundColor: theme.colors.box.warning.background,
        borderRadius: 10,
        padding: 10,
    },
    noticeText: {
        fontSize: 12.5,
        lineHeight: 17.5,
        color: theme.colors.box.warning.text,
        ...Typography.default(),
    },
    errorText: {
        fontSize: 13,
        color: theme.colors.textDestructive,
        ...Typography.default(),
    },
    primaryBtn: {
        backgroundColor: theme.colors.button.primary.background,
        borderRadius: 12,
        paddingVertical: 13,
        alignItems: 'center',
        justifyContent: 'center',
        marginTop: 2,
    },
    primaryBtnDisabled: {
        opacity: 0.45,
    },
    primaryBtnText: {
        fontSize: 15,
        color: theme.colors.button.primary.tint,
        ...Typography.default('semiBold'),
    },
}));
