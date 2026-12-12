import React from 'react';
import { Platform } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { useSettingMutable } from '@/sync/storage';
import { Switch } from '@/components/Switch';
import { t } from '@/text';
import { sync } from '@/sync/sync';
import { getServerUrl } from '@/sync/serverConfig';
import { encodeBase64 } from '@/encryption/base64';

const CLI_RUNTIME_FEATURE_FLAGS_KV_KEY = 'cli_runtime_feature_flags';

async function mirrorCliFeatureFlagsToKv(flags: {
    claudeIdleCompactionEnabled: boolean;
    idleSubprocessStopEnabled: boolean;
}): Promise<void> {
    const token = sync.getCredentials()?.token;
    if (!token) return;
    const serverUrl = getServerUrl();
    const headers = {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
    };
    try {
        let version = -1;
        const getRes = await fetch(`${serverUrl}/v1/kv/${encodeURIComponent(CLI_RUNTIME_FEATURE_FLAGS_KV_KEY)}`, {
            headers,
        });
        if (getRes.ok) {
            const existing = await getRes.json();
            if (typeof existing?.version === 'number') {
                version = existing.version;
            }
        }
        const json = JSON.stringify({
            v: 1,
            claudeIdleCompactionEnabled: flags.claudeIdleCompactionEnabled,
            idleSubprocessStopEnabled: flags.idleSubprocessStopEnabled,
            updatedAt: Date.now(),
        });
        const encoded = encodeBase64(new TextEncoder().encode(json));
        await fetch(`${serverUrl}/v1/kv`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                mutations: [
                    {
                        key: CLI_RUNTIME_FEATURE_FLAGS_KV_KEY,
                        value: encoded,
                        version,
                    },
                ],
            }),
        });
    } catch {
        // Best-effort KV mirror; account settings already persist the source of truth
    }
}

export default function FeaturesSettingsScreen() {
    const [experiments, setExperiments] = useSettingMutable('experiments');
    const [agentInputEnterToSend, setAgentInputEnterToSend] = useSettingMutable('agentInputEnterToSend');
    const [claudeIdleCompactionEnabled, setClaudeIdleCompactionEnabled] = useSettingMutable('claudeIdleCompactionEnabled');
    const [idleSubprocessStopEnabled, setIdleSubprocessStopEnabled] = useSettingMutable('idleSubprocessStopEnabled');

    const updateCliFlag = React.useCallback(
        (patch: Partial<{
            claudeIdleCompactionEnabled: boolean;
            idleSubprocessStopEnabled: boolean;
        }>) => {
            const next = {
                claudeIdleCompactionEnabled: patch.claudeIdleCompactionEnabled ?? claudeIdleCompactionEnabled,
                idleSubprocessStopEnabled: patch.idleSubprocessStopEnabled ?? idleSubprocessStopEnabled,
            };
            if (patch.claudeIdleCompactionEnabled !== undefined) {
                setClaudeIdleCompactionEnabled(patch.claudeIdleCompactionEnabled);
            }
            if (patch.idleSubprocessStopEnabled !== undefined) {
                setIdleSubprocessStopEnabled(patch.idleSubprocessStopEnabled);
            }
            void mirrorCliFeatureFlagsToKv(next);
        },
        [
            claudeIdleCompactionEnabled,
            idleSubprocessStopEnabled,
            setClaudeIdleCompactionEnabled,
            setIdleSubprocessStopEnabled,
        ],
    );

    return (
        <ItemList style={{ paddingTop: 0 }}>
            {/* Experimental Features */}
            <ItemGroup
                title={t('settingsFeatures.experiments')}
                footer={t('settingsFeatures.experimentsDescription')}
            >
                <Item
                    title={t('settingsFeatures.experimentalFeatures')}
                    subtitle={experiments ? t('settingsFeatures.experimentalFeaturesEnabled') : t('settingsFeatures.experimentalFeaturesDisabled')}
                    icon={<Ionicons name="flask-outline" size={29} color="#5856D6" />}
                    rightElement={
                        <Switch
                            value={experiments}
                            onValueChange={setExperiments}
                        />
                    }
                    showChevron={false}
                />
                <Item
                    title={t('settingsFeatures.claudeIdleCompaction')}
                    subtitle={t('settingsFeatures.claudeIdleCompactionSubtitle')}
                    icon={<Ionicons name="archive-outline" size={26} color="#007AFF" />}
                    rightElement={
                        <Switch
                            value={claudeIdleCompactionEnabled}
                            onValueChange={(value) => updateCliFlag({ claudeIdleCompactionEnabled: value })}
                        />
                    }
                    showChevron={false}
                />
                <Item
                    title={t('settingsFeatures.idleSubprocessStop')}
                    subtitle={t('settingsFeatures.idleSubprocessStopSubtitle')}
                    icon={<Ionicons name="leaf-outline" size={26} color="#34C759" />}
                    rightElement={
                        <Switch
                            value={idleSubprocessStopEnabled}
                            onValueChange={(value) => updateCliFlag({ idleSubprocessStopEnabled: value })}
                        />
                    }
                    showChevron={false}
                />
            </ItemGroup>

            {/* Web-only Features */}
            {Platform.OS === 'web' && (
                <ItemGroup
                    title={t('settingsFeatures.webFeatures')}
                    footer={t('settingsFeatures.webFeaturesDescription')}
                >
                    <Item
                        title={t('settingsFeatures.enterToSend')}
                        subtitle={agentInputEnterToSend ? t('settingsFeatures.enterToSendEnabled') : t('settingsFeatures.enterToSendDisabled')}
                        icon={<Ionicons name="return-down-forward-outline" size={29} color="#007AFF" />}
                        rightElement={
                            <Switch
                                value={agentInputEnterToSend}
                                onValueChange={setAgentInputEnterToSend}
                            />
                        }
                        showChevron={false}
                    />
                </ItemGroup>
            )}
        </ItemList>
    );
}
