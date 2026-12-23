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

interface CliRuntimeFeatureFlagsPayload {
    claudeIdleCompactionEnabled: boolean;
    idleSubprocessStopEnabled: boolean;
    idleSessionHibernateEnabled: boolean;
    cliAutoUpdateEnabled: boolean;
}

let kvMirrorChain: Promise<void> = Promise.resolve();

async function writeCliFeatureFlagsToKv(flags: CliRuntimeFeatureFlagsPayload): Promise<void> {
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
            ...flags,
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

function mirrorCliFeatureFlagsToKv(flags: CliRuntimeFeatureFlagsPayload): Promise<void> {
    const run = () => writeCliFeatureFlagsToKv(flags);
    kvMirrorChain = kvMirrorChain.then(run, run);
    return kvMirrorChain;
}

export default function FeaturesSettingsScreen() {
    const [experiments, setExperiments] = useSettingMutable('experiments');
    const [agentInputEnterToSend, setAgentInputEnterToSend] = useSettingMutable('agentInputEnterToSend');
    const [claudeIdleCompactionEnabled, setClaudeIdleCompactionEnabled] = useSettingMutable('claudeIdleCompactionEnabled');
    const [idleSubprocessStopEnabled, setIdleSubprocessStopEnabled] = useSettingMutable('idleSubprocessStopEnabled');
    const [idleSessionHibernateEnabled, setIdleSessionHibernateEnabled] = useSettingMutable('idleSessionHibernateEnabled');
    const [cliAutoUpdateEnabled, setCliAutoUpdateEnabled] = useSettingMutable('cliAutoUpdateEnabled');

    const updateCliFlag = React.useCallback(
        (patch: Partial<CliRuntimeFeatureFlagsPayload>) => {
            const next: CliRuntimeFeatureFlagsPayload = {
                claudeIdleCompactionEnabled: patch.claudeIdleCompactionEnabled ?? claudeIdleCompactionEnabled,
                idleSubprocessStopEnabled: patch.idleSubprocessStopEnabled ?? idleSubprocessStopEnabled,
                idleSessionHibernateEnabled: patch.idleSessionHibernateEnabled ?? idleSessionHibernateEnabled,
                cliAutoUpdateEnabled: patch.cliAutoUpdateEnabled ?? cliAutoUpdateEnabled,
            };
            if (patch.claudeIdleCompactionEnabled !== undefined) {
                setClaudeIdleCompactionEnabled(patch.claudeIdleCompactionEnabled);
            }
            if (patch.idleSubprocessStopEnabled !== undefined) {
                setIdleSubprocessStopEnabled(patch.idleSubprocessStopEnabled);
            }
            if (patch.idleSessionHibernateEnabled !== undefined) {
                setIdleSessionHibernateEnabled(patch.idleSessionHibernateEnabled);
            }
            if (patch.cliAutoUpdateEnabled !== undefined) {
                setCliAutoUpdateEnabled(patch.cliAutoUpdateEnabled);
            }
            void mirrorCliFeatureFlagsToKv(next);
        },
        [
            claudeIdleCompactionEnabled,
            idleSubprocessStopEnabled,
            idleSessionHibernateEnabled,
            cliAutoUpdateEnabled,
            setClaudeIdleCompactionEnabled,
            setIdleSubprocessStopEnabled,
            setIdleSessionHibernateEnabled,
            setCliAutoUpdateEnabled,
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
                <Item
                    title={t('settingsFeatures.idleSessionHibernate')}
                    subtitle={t('settingsFeatures.idleSessionHibernateSubtitle')}
                    icon={<Ionicons name="moon-outline" size={26} color="#AF52DE" />}
                    rightElement={
                        <Switch
                            value={idleSessionHibernateEnabled}
                            onValueChange={(value) => updateCliFlag({ idleSessionHibernateEnabled: value })}
                        />
                    }
                    showChevron={false}
                />
                <Item
                    title={t('settingsFeatures.cliAutoUpdate')}
                    subtitle={t('settingsFeatures.cliAutoUpdateSubtitle')}
                    icon={<Ionicons name="cloud-download-outline" size={26} color="#FF9500" />}
                    rightElement={
                        <Switch
                            value={cliAutoUpdateEnabled}
                            onValueChange={(value) => updateCliFlag({ cliAutoUpdateEnabled: value })}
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
