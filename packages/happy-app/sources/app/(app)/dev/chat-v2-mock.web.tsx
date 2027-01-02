import * as React from 'react';
import { Stack } from 'expo-router';
import {
    type Background500UnreadScenario,
    type CallbackRedactResetScenario,
    type ChatV2Repository,
    ChatListV2Store,
    type Long2000MainScenario,
    MOCK_NETWORK_PRESETS,
    MOCK_SCENARIO_CATALOG,
    type MockDecodedPayload,
    type MockNetworkPreset,
    type MockScenarioId,
    RealWallClock,
    type StreamingLargeTurnScenario,
    buildBackground500UnreadScenario,
    buildCallbackRedactResetScenario,
    buildLong2000MainScenario,
    buildStreamingLargeTurnScenario,
    decodeMockPayload,
    encodeMockPayload,
} from '@/sync/chatV2';
import { createIndexedDBChatV2Repository } from '@/sync/chatV2/repository/v2Repository';
import {
    ChatListV2,
    type ChatListV2WebDebugMetrics,
} from '@/components/ChatListV2.web';
import { isDevMockAccessAllowed } from '@/components/chatV2/chatV2WebAdapter';

type AnyMockScenario =
    | Long2000MainScenario
    | StreamingLargeTurnScenario
    | Background500UnreadScenario
    | CallbackRedactResetScenario;

const ALL_PRESETS = Object.keys(MOCK_NETWORK_PRESETS) as MockNetworkPreset[];
const VALID_SCENARIO_IDS = new Set<string>(MOCK_SCENARIO_CATALOG.map((s) => s.id));
const DEFAULT_ACCOUNT_KEY = 'dev-web-chat-v2-mock-account';

// P1-7 & S5: Strictly isolated IndexedDB namespace & BroadcastChannel for Dev Mock harness.
// `storage: null, storageEventTarget: null` completely disables the shared `happy:chatV2:cacheEpoch:*`
// `localStorage` fallback so mock clear-cache can NEVER pollute or listen to real account caches,
// while preserving full cross-tab Clear Cache synchronization via the dedicated BroadcastChannel.
export const MOCK_V2_DB_NAME = 'happy-chat-v2-dev-mock-cache';
export const MOCK_V2_BROADCAST_CHANNEL = 'happy-chat-v2-dev-mock-epoch';
export { isDevMockAccessAllowed };

let isolatedMockRepoSingleton: ChatV2Repository | null = null;
function getIsolatedMockRepository(): ChatV2Repository {
    if (!isolatedMockRepoSingleton) {
        isolatedMockRepoSingleton = createIndexedDBChatV2Repository({
            dbName: MOCK_V2_DB_NAME,
            broadcastChannelName: MOCK_V2_BROADCAST_CHANNEL,
            storage: null,
            storageEventTarget: null,
        });
    }
    return isolatedMockRepoSingleton;
}

function isDevMockPageAccessible(): boolean {
    const isDevFlag = typeof __DEV__ !== 'undefined' && __DEV__ === true;
    const hostname =
        typeof window !== 'undefined' && window.location ? window.location.hostname : null;
    return isDevMockAccessAllowed({ isDevFlag, hostname });
}

function parsePresetParam(raw: string | null): MockNetworkPreset {
    if (!raw) return 'fast';
    if (raw === 'normal') return 'fast';
    if (raw in MOCK_NETWORK_PRESETS) return raw as MockNetworkPreset;
    return 'fast';
}

function parseScenarioParam(raw: string | null): MockScenarioId {
    if (raw && VALID_SCENARIO_IDS.has(raw)) {
        return raw as MockScenarioId;
    }
    return 'long_2000_main';
}

function readInitialQueryParams(): {
    scenario: MockScenarioId;
    preset: MockNetworkPreset;
    steps: number;
    accountKey: string;
    sessionIdOverride: string | null;
    autoBgUnread: number;
    initiallyHidden: boolean;
    containerWidthPx: number | null;
    containerHeightPx: number | null;
} {
    if (typeof window === 'undefined') {
        return {
            scenario: 'long_2000_main',
            preset: 'fast',
            steps: 220,
            accountKey: DEFAULT_ACCOUNT_KEY,
            sessionIdOverride: null,
            autoBgUnread: 0,
            initiallyHidden: false,
            containerWidthPx: null,
            containerHeightPx: null,
        };
    }
    const params = new URLSearchParams(window.location.search);
    const stepsRaw = Number(params.get('steps') ?? '220');
    const autoBgRaw = Number(params.get('autoBgUnread') ?? '0');
    const widthRaw = params.get('containerWidth') ? Number(params.get('containerWidth')) : NaN;
    const heightRaw = params.get('containerHeight') ? Number(params.get('containerHeight')) : NaN;
    return {
        scenario: parseScenarioParam(params.get('scenario')),
        preset: parsePresetParam(params.get('preset')),
        steps:
            Number.isFinite(stepsRaw) && stepsRaw >= 10
                ? Math.min(2000, Math.floor(stepsRaw))
                : 220,
        accountKey: params.get('accountKey')?.trim() || DEFAULT_ACCOUNT_KEY,
        sessionIdOverride: params.get('sessionId')?.trim() || null,
        autoBgUnread:
            Number.isFinite(autoBgRaw) && autoBgRaw > 0
                ? Math.min(2000, Math.floor(autoBgRaw))
                : 0,
        initiallyHidden: params.get('initiallyHidden') === '1' || params.get('initiallyHidden') === 'true',
        containerWidthPx: Number.isFinite(widthRaw) && widthRaw >= 240 ? Math.floor(widthRaw) : null,
        containerHeightPx: Number.isFinite(heightRaw) && heightRaw >= 100 ? Math.floor(heightRaw) : null,
    };
}

function syncUrlParams(scenario: MockScenarioId, preset: MockNetworkPreset): void {
    if (typeof window === 'undefined' || !window.history?.replaceState) return;
    try {
        const url = new URL(window.location.href);
        url.searchParams.set('scenario', scenario);
        url.searchParams.set('preset', preset);
        window.history.replaceState(null, '', url.toString());
    } catch {
        // Ignore in non-standard URL contexts
    }
}

function buildScenarioInstance(args: {
    scenarioId: MockScenarioId;
    preset: MockNetworkPreset;
    steps: number;
    sessionIdOverride: string | null;
}): AnyMockScenario {
    const clock = new RealWallClock();
    const base = {
        preset: args.preset,
        clock,
        ...(args.sessionIdOverride ? { sessionId: args.sessionIdOverride } : {}),
    };
    switch (args.scenarioId) {
        case 'long_2000_main':
            return buildLong2000MainScenario({ ...base, targetMainCount: 2000 });
        case 'streaming_large_turn':
            return buildStreamingLargeTurnScenario({ ...base, stepCount: args.steps });
        case 'background_500_unread':
            return buildBackground500UnreadScenario({
                ...base,
                initialMessageCount: 60,
                wasAtBottomAtLeave: true,
            });
        case 'callback_redact_reset':
            return buildCallbackRedactResetScenario(base);
    }
}

interface ActiveBundle {
    scenario: AnyMockScenario;
    store: ChatListV2Store<MockDecodedPayload>;
    repository: ChatV2Repository;
    accountKey: string;
}

declare global {
    interface Window {
        __CHAT_V2_MOCK_DEBUG__?: {
            getSnapshot: () => ReturnType<ChatListV2Store<MockDecodedPayload>['getSnapshot']>;
            getStore: () => ChatListV2Store<MockDecodedPayload>;
            getScenario: () => AnyMockScenario;
            getRepository: () => ChatV2Repository;
            getDbName: () => string;
            getMetrics: () => ChatListV2WebDebugMetrics | null;
            getStorageMode: () => string;
            appendBackgroundUnread: (count?: number) => void;
            triggerClearCache: () => Promise<number>;
            setPreset: (preset: MockNetworkPreset) => void;
            setScenario: (scenarioId: MockScenarioId) => void;
            setListHidden: (hidden: boolean) => void;
            setContainerHeight: (heightPx: number | null) => void;
            setContainerWidth: (widthPx: number | null) => void;
            switchSessionWithCustomStore: (nextStore: ChatListV2Store<MockDecodedPayload> | null) => void;
        };
    }
}

export default function ChatV2MockWebPage() {
    const allowed = React.useMemo(() => isDevMockPageAccessible(), []);
    if (!allowed) {
        return (
            <>
                <Stack.Screen options={{ headerShown: false, title: 'Unavailable' }} />
                <div
                    data-v2-mock-blocked="true"
                    style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        height: '100vh',
                        fontFamily: 'sans-serif',
                        color: '#475569',
                    }}
                >
                    ChatListV2 Dev Mock Harness is disabled in production environments.
                </div>
            </>
        );
    }
    return <ChatV2MockWebWorkbench />;
}

function ChatV2MockWebWorkbench() {
    const initial = React.useMemo(() => readInitialQueryParams(), []);
    const mockRepository = React.useMemo(() => getIsolatedMockRepository(), []);

    const [scenarioId, setScenarioId] = React.useState<MockScenarioId>(initial.scenario);
    const [preset, setPreset] = React.useState<MockNetworkPreset>(initial.preset);
    const [wsDisconnected, setWsDisconnected] = React.useState(false);
    const [isDark, setIsDark] = React.useState(false);
    const [showMinimap, setShowMinimap] = React.useState(true);
    const [listHidden, setListHidden] = React.useState(initial.initiallyHidden);
    const [containerHeightPx, setContainerHeightPx] = React.useState<number | null>(
        initial.containerHeightPx,
    );
    const [containerWidthPx, setContainerWidthPx] = React.useState<number | null>(
        initial.containerWidthPx,
    );
    const [overrideStore, setOverrideStore] = React.useState<ChatListV2Store<MockDecodedPayload> | null>(
        null,
    );
    const [streamAutoPlaying, setStreamAutoPlaying] = React.useState(false);
    const [composerText, setComposerText] = React.useState('');
    const [eventLog, setEventLog] = React.useState<string[]>([]);
    const [debugMetrics, setDebugMetrics] = React.useState<ChatListV2WebDebugMetrics | null>(null);
    const debugMetricsRef = React.useRef<ChatListV2WebDebugMetrics | null>(null);

    const pushLog = React.useCallback((msg: string) => {
        const stamp = new Date().toISOString().slice(11, 23);
        setEventLog((prev) => [`[${stamp}] ${msg}`, ...prev].slice(0, 40));
    }, []);

    const bundle: ActiveBundle = React.useMemo(() => {
        const scenario = buildScenarioInstance({
            scenarioId,
            preset,
            steps: initial.steps,
            sessionIdOverride: initial.sessionIdOverride,
        });
        const store = new ChatListV2Store<MockDecodedPayload>({
            accountKey: initial.accountKey,
            sessionId: scenario.sessionId,
            remote: scenario.remote,
            repository: mockRepository,
            decrypt: decodeMockPayload,
            pageSize: 50,
            l2MaxRows: 250,
            processPageSize: 80,
            processL2MaxRowsPerTurn: 200,
            initialOnline: preset !== 'offline',
        });
        return {
            scenario,
            store,
            repository: mockRepository,
            accountKey: initial.accountKey,
        };
        // Recreate store only when scenarioId changes; preset changes mutate remote live!
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [scenarioId, initial.accountKey, initial.sessionIdOverride, initial.steps, mockRepository]);

    const activeStore = overrideStore ?? bundle.store;

    const snapshot = React.useSyncExternalStore(
        activeStore.subscribe,
        activeStore.getSnapshot,
        activeStore.getSnapshot,
    );

    const storageMode = mockRepository.getStorageMode?.() ?? 'indexeddb';

    // Open session on mount / scenario change & dispose cleanly on unmount
    React.useEffect(() => {
        let disposed = false;
        setWsDisconnected(preset === 'offline');
        setStreamAutoPlaying(false);

        const open = async () => {
            pushLog(
                `Opening scenario=${bundle.scenario.id} session=${bundle.scenario.sessionId} preset=${preset} db=${MOCK_V2_DB_NAME}`,
            );
            await bundle.store.openSession({ waitForRemote: false }).catch(() => {});
            if (disposed) return;

            if (initial.autoBgUnread > 0) {
                setTimeout(() => {
                    if (disposed) return;
                    appendUnreadOnScenario(bundle.scenario, initial.autoBgUnread);
                    pushLog(`Auto-injected +${initial.autoBgUnread} background unread`);
                }, 400);
            }
        };
        void open();

        return () => {
            disposed = true;
            bundle.store.onSessionLifecycle('navigate_away');
            bundle.store.dispose();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [bundle]);

    const handlePresetChange = React.useCallback(
        (nextPreset: MockNetworkPreset) => {
            setPreset(nextPreset);
            syncUrlParams(scenarioId, nextPreset);
            bundle.scenario.remote.setPreset(nextPreset);
            const online = nextPreset !== 'offline';
            setWsDisconnected(!online);
            void bundle.store.setOnline(online).catch(() => {});
            pushLog(`Preset -> ${nextPreset} (online=${online})`);
        },
        [bundle, pushLog, scenarioId],
    );

    const handleScenarioChange = React.useCallback(
        (nextScenario: MockScenarioId) => {
            setOverrideStore(null);
            setScenarioId(nextScenario);
            syncUrlParams(nextScenario, preset);
            pushLog(`Scenario -> ${nextScenario}`);
        },
        [preset, pushLog],
    );

    const appendUnreadOnScenario = React.useCallback(
        (scenario: AnyMockScenario, count = 500) => {
            if (scenario.id === 'background_500_unread') {
                const res = scenario.appendBackgroundMessages(count);
                pushLog(
                    `Appended +${res.addedCount} unread (latest=#${res.newLatestMainSeq}, totalReadable=${res.newTotalReadable})`,
                );
                return;
            }
            const now = Date.now();
            const wmBefore = scenario.server.getSessionWatermark();
            for (let i = 1; i <= count; i++) {
                const seqHint = wmBefore.mainLatestSeq + i;
                scenario.server.executeCommand({
                    sessionId: scenario.sessionId,
                    operationId: `op_dev_bg_${now}_${i}`,
                    issuedAt: now + i,
                    domain: 'client',
                    type: 'SendUserMessage',
                    localId: `loc_dev_bg_${now}_${i}`,
                    mainId: `m_dev_bg_${now}_${i}`,
                    landmark: i % 100 === 1 ? 'prompt' : null,
                    previewCiphertext: i % 100 === 1 ? `bg unread #${seqHint}` : null,
                    content: encodeMockPayload({
                        kind: 'markdown',
                        text: `Background unread message #${seqHint} (batch +${count})`,
                    }),
                });
            }
            const wmAfter = scenario.server.getSessionWatermark();
            pushLog(
                `Appended +${count} unread (latest=#${wmAfter.mainLatestSeq}, totalReadable=${wmAfter.totalReadable})`,
            );
        },
        [pushLog],
    );

    // Auto-streaming timer for `streaming_large_turn`
    React.useEffect(() => {
        if (!streamAutoPlaying || bundle.scenario.id !== 'streaming_large_turn') return;
        const streamingScenario = bundle.scenario;
        const timer = setInterval(() => {
            streamingScenario.emitNextStreamDelta();
        }, 120);
        return () => clearInterval(timer);
    }, [bundle.scenario, streamAutoPlaying]);

    // P1-7: Mount structured debug handle strictly within dev/local workbench lifetime and clean up on unmount
    React.useEffect(() => {
        if (typeof window === 'undefined' || !isDevMockPageAccessible()) return;
        window.__CHAT_V2_MOCK_DEBUG__ = {
            getSnapshot: () => activeStore.getSnapshot(),
            getStore: () => activeStore,
            getScenario: () => bundle.scenario,
            getRepository: () => mockRepository,
            getDbName: () => MOCK_V2_DB_NAME,
            getMetrics: () => debugMetricsRef.current,
            getStorageMode: () => storageMode,
            appendBackgroundUnread: (count = 500) => appendUnreadOnScenario(bundle.scenario, count),
            triggerClearCache: () => activeStore.clearAllV2Caches({ reloadIfOpen: true }),
            setPreset: handlePresetChange,
            setScenario: handleScenarioChange,
            setListHidden,
            setContainerHeight: setContainerHeightPx,
            setContainerWidth: setContainerWidthPx,
            switchSessionWithCustomStore: setOverrideStore,
        };
        return () => {
            delete window.__CHAT_V2_MOCK_DEBUG__;
        };
    }, [
        activeStore,
        appendUnreadOnScenario,
        bundle.scenario,
        handlePresetChange,
        handleScenarioChange,
        mockRepository,
        storageMode,
    ]);

    const handleToggleWs = React.useCallback(() => {
        if (wsDisconnected) {
            bundle.scenario.remote.simulateWsReconnect();
            setWsDisconnected(false);
            void bundle.store.reconnectAndReconcile().catch(() => {});
            pushLog('WS reconnected & reconciled');
        } else {
            bundle.scenario.remote.simulateWsDisconnect();
            setWsDisconnected(true);
            pushLog('WS disconnected');
        }
    }, [bundle, pushLog, wsDisconnected]);

    const handleInject503 = React.useCallback(() => {
        bundle.scenario.remote.injectNextError('any', 'http_503', 2);
        pushLog('Injected 2x HTTP 503 on next requests');
    }, [bundle, pushLog]);

    const handleTriggerClearCache = React.useCallback(async () => {
        const nextEpoch = await activeStore.clearAllV2Caches({ reloadIfOpen: true });
        pushLog(`Cleared isolated mock v2 cache (${MOCK_V2_DB_NAME}) -> cacheEpoch=${nextEpoch}`);
    }, [activeStore, pushLog]);

    const handleOpenSecondTab = React.useCallback(() => {
        if (typeof window === 'undefined') return;
        const url = new URL(window.location.href);
        url.searchParams.set('scenario', scenarioId);
        url.searchParams.set('preset', preset);
        window.open(url.toString(), '_blank', 'noopener');
        pushLog('Opened peer tab sharing isolated mock IndexedDB');
    }, [preset, pushLog, scenarioId]);

    const handleSendNextMessage = React.useCallback(async () => {
        const text =
            composerText.trim() || `Follow-up user message at ${new Date().toLocaleTimeString()}`;
        setComposerText('');
        const now = Date.now();
        try {
            await activeStore.sendUserMessage({
                operationId: `op_send_web_${now}`,
                localId: `loc_send_web_${now}`,
                mainId: `m_send_web_${now}`,
                landmark: 'prompt',
                previewCiphertext: text.slice(0, 48),
                content: encodeMockPayload({
                    kind: 'markdown',
                    text,
                }),
            });
            pushLog(`Sent user message: "${text.slice(0, 32)}"`);
        } catch (err) {
            pushLog(`Send failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }, [activeStore, composerText, pushLog]);

    const handleSimulateBackgroundReopen = React.useCallback(async () => {
        if (bundle.scenario.id !== 'background_500_unread') {
            appendUnreadOnScenario(bundle.scenario, 500);
            return;
        }
        const bgScenario = bundle.scenario;
        const epoch = await mockRepository.getCacheEpoch(bundle.accountKey);
        await mockRepository.saveReadingPosition(
            bundle.accountKey,
            bgScenario.sessionId,
            {
                ...bgScenario.savedReadingPosition,
                lastBottomVisibleBoundary: {
                    mainId: bgScenario.savedReadingPosition.anchorMainId,
                    mainSeq: bgScenario.savedReadingPosition.anchorMainSeq,
                    readableThrough: bgScenario.savedReadingPosition.anchorMainSeq,
                },
            },
            epoch,
        );
        bundle.store.onSessionLifecycle('navigate_away');
        const res = bgScenario.appendBackgroundMessages(500);
        await bundle.store.openSession({ waitForRemote: false });
        pushLog(
            `Simulated leave + +500 unread + reopen (latest=#${res.newLatestMainSeq}, unread=${res.addedCount})`,
        );
    }, [appendUnreadOnScenario, bundle, mockRepository, pushLog]);

    const handleTriggerSnapshotReset = React.useCallback(async () => {
        if (bundle.scenario.id === 'callback_redact_reset') {
            const res = bundle.scenario.triggerSnapshotReset(5);
            pushLog(
                `Triggered snapshot reset (minRetained=${res.minRetainedChangeSeq}, latest=#${res.latestMainSeq})`,
            );
        } else {
            const wm = bundle.scenario.server.getSessionWatermark();
            bundle.scenario.server.advanceMinRetainedChangeSeq(wm.mainChangeSeq);
            pushLog(`Advanced minRetainedChangeSeq=${wm.mainChangeSeq}`);
        }
        await bundle.store.catchUpMainChanges().catch(() => {});
    }, [bundle, pushLog]);

    const handleDebugMetrics = React.useCallback((m: ChatListV2WebDebugMetrics) => {
        debugMetricsRef.current = m;
        setDebugMetrics(m);
    }, []);

    const bg = isDark ? '#020617' : '#f1f5f9';
    const panelBg = isDark ? '#0f172a' : '#ffffff';
    const border = isDark ? '#1e293b' : '#cbd5e1';
    const textPrimary = isDark ? '#f8fafc' : '#0f172a';
    const textMuted = isDark ? '#94a3b8' : '#475569';

    const pillBtn = (active: boolean): React.CSSProperties => ({
        border: `1px solid ${active ? '#2563eb' : border}`,
        backgroundColor: active ? '#2563eb' : panelBg,
        color: active ? '#ffffff' : textPrimary,
        borderRadius: 6,
        padding: '4px 9px',
        fontSize: 11,
        fontWeight: active ? 600 : 500,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
    });

    const actionBtn: React.CSSProperties = {
        border: `1px solid ${border}`,
        backgroundColor: panelBg,
        color: textPrimary,
        borderRadius: 6,
        padding: '4px 9px',
        fontSize: 11,
        fontWeight: 500,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
    };

    const diagItems: Array<[string, string | number | boolean]> = [
        ['db', MOCK_V2_DB_NAME],
        ['storageMode', storageMode],
        ['cacheEpoch', snapshot.cacheEpoch],
        ['windowEpoch', snapshot.windowEpoch],
        ['visitEpoch', snapshot.visitEpoch],
        ['mode', snapshot.readingState.mode],
        ['anchorMainSeq', snapshot.readingState.anchorMainSeq],
        ['bottomVisibleSeq', snapshot.readingState.bottomVisibleBoundary.mainSeq],
        ['unreadBelowCount', snapshot.unreadBelowCount],
        [
            'hasMoreOlder/Newer',
            `${snapshot.hasMoreOlder ? 'Y' : 'N'}/${snapshot.hasMoreNewer ? 'Y' : 'N'}`,
        ],
        ['expandedTurnIds', snapshot.expandedTurnIds.join(',') || 'none'],
        ['l2Count', `${snapshot.l2MainRowCount}/${snapshot.items.length}`],
        [
            'landmarks',
            `${snapshot.landmarks.length}${snapshot.firstStableFrameNotified ? '' : '(deferred)'}`,
        ],
        ['online', snapshot.isOnline ? 'yes' : 'no'],
        ['reset', snapshot.resetState],
    ];

    return (
        <>
            <Stack.Screen options={{ headerShown: false, title: 'ChatList V2 Web Mock' }} />
            <div
                data-v2-mock-page="true"
                data-v2-mock-db={MOCK_V2_DB_NAME}
                style={{
                    display: 'flex',
                    flexDirection: 'column',
                    height: '100vh',
                    width: '100vw',
                    overflow: 'hidden',
                    backgroundColor: bg,
                    color: textPrimary,
                    fontFamily:
                        '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
                }}
            >
                {/* Top Control & Fault Injection Bar */}
                <header
                    style={{
                        backgroundColor: panelBg,
                        borderBottom: `1px solid ${border}`,
                        padding: '8px 12px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                        flexShrink: 0,
                    }}
                >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 13, marginRight: 4 }}>
                            ChatListV2 Web Mock
                        </strong>
                        {MOCK_SCENARIO_CATALOG.map((item) => (
                            <button
                                key={item.id}
                                type="button"
                                data-v2-scenario-btn={item.id}
                                onClick={() => handleScenarioChange(item.id)}
                                style={pillBtn(scenarioId === item.id)}
                                title={item.description}
                            >
                                {item.title}
                            </button>
                        ))}
                        <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                            <button
                                type="button"
                                onClick={() => setShowMinimap((v) => !v)}
                                style={actionBtn}
                            >
                                {showMinimap ? 'Hide Minimap' : 'Show Minimap'}
                            </button>
                            <button
                                type="button"
                                onClick={() => setIsDark((v) => !v)}
                                style={actionBtn}
                            >
                                {isDark ? 'Light' : 'Dark'}
                            </button>
                        </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 11, color: textMuted, fontWeight: 600 }}>
                            Network:
                        </span>
                        {ALL_PRESETS.map((p) => (
                            <button
                                key={p}
                                type="button"
                                data-v2-preset-btn={p}
                                onClick={() => handlePresetChange(p)}
                                style={pillBtn(preset === p)}
                            >
                                {p}
                            </button>
                        ))}
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <button
                            type="button"
                            data-v2-btn-ws-toggle="true"
                            onClick={handleToggleWs}
                            style={actionBtn}
                        >
                            {wsDisconnected ? 'Reconnect WS' : 'Disconnect WS'}
                        </button>
                        <button
                            type="button"
                            data-v2-btn-inject-503="true"
                            onClick={handleInject503}
                            style={actionBtn}
                        >
                            Inject 503 (x2)
                        </button>
                        <button
                            type="button"
                            data-v2-btn-bg-unread="true"
                            onClick={() => appendUnreadOnScenario(bundle.scenario, 500)}
                            style={actionBtn}
                        >
                            +500 Unread
                        </button>
                        {bundle.scenario.id === 'background_500_unread' && (
                            <button
                                type="button"
                                data-v2-btn-bg-reopen="true"
                                onClick={() => void handleSimulateBackgroundReopen()}
                                style={{
                                    ...actionBtn,
                                    borderColor: '#2563eb',
                                    color: '#2563eb',
                                    fontWeight: 600,
                                }}
                            >
                                Leave + 500 Unread + Reopen
                            </button>
                        )}
                        <button
                            type="button"
                            data-v2-btn-jump-1="true"
                            onClick={() => void activeStore.jumpToMainSeq(1).catch(() => {})}
                            style={actionBtn}
                        >
                            Jump #1
                        </button>
                        <button
                            type="button"
                            data-v2-btn-jump-mid="true"
                            onClick={() =>
                                void activeStore
                                    .jumpToMainSeq(
                                        Math.max(1, Math.floor(snapshot.latestMainSeq / 2)),
                                    )
                                    .catch(() => {})
                            }
                            style={actionBtn}
                        >
                            Jump Mid
                        </button>
                        {bundle.scenario.id === 'streaming_large_turn' && (
                            <>
                                <button
                                    type="button"
                                    data-v2-btn-stream-toggle="true"
                                    onClick={() => setStreamAutoPlaying((v) => !v)}
                                    style={pillBtn(streamAutoPlaying)}
                                >
                                    {streamAutoPlaying ? 'Pause Stream' : 'Start Stream'}
                                </button>
                                <button
                                    type="button"
                                    data-v2-btn-stream-step="true"
                                    onClick={() => {
                                        if (bundle.scenario.id === 'streaming_large_turn') {
                                            bundle.scenario.emitNextStreamDelta();
                                            bundle.scenario.appendNextProcessStep();
                                            pushLog('Emitted stream delta + process step');
                                        }
                                    }}
                                    style={actionBtn}
                                >
                                    +1 Step & Delta
                                </button>
                                <button
                                    type="button"
                                    data-v2-btn-stream-preview="true"
                                    onClick={() => {
                                        if (bundle.scenario.id === 'streaming_large_turn') {
                                            bundle.scenario.resolveHtmlPreviewCard();
                                            pushLog('Resolved HTML preview card');
                                        }
                                    }}
                                    style={actionBtn}
                                >
                                    Resolve HTML Card
                                </button>
                                <button
                                    type="button"
                                    data-v2-btn-stream-finalize="true"
                                    onClick={() => {
                                        if (bundle.scenario.id === 'streaming_large_turn') {
                                            setStreamAutoPlaying(false);
                                            bundle.scenario.finalizeActiveTurn();
                                            pushLog(
                                                'Finalized active turn (kept expanded until next send/leave)',
                                            );
                                        }
                                    }}
                                    style={{
                                        ...actionBtn,
                                        borderColor: '#059669',
                                        color: '#059669',
                                    }}
                                >
                                    Finalize Turn
                                </button>
                            </>
                        )}
                        {bundle.scenario.id === 'callback_redact_reset' && (
                            <button
                                type="button"
                                data-v2-btn-snapshot-reset="true"
                                onClick={() => void handleTriggerSnapshotReset()}
                                style={actionBtn}
                            >
                                Trigger Snapshot Reset
                            </button>
                        )}
                        <button
                            type="button"
                            data-v2-btn-open-tab="true"
                            onClick={handleOpenSecondTab}
                            style={actionBtn}
                        >
                            Open Peer Tab
                        </button>
                        <button
                            type="button"
                            data-v2-btn-clear-cache="true"
                            onClick={() => void handleTriggerClearCache()}
                            style={{
                                ...actionBtn,
                                borderColor: '#dc2626',
                                color: '#dc2626',
                                fontWeight: 600,
                            }}
                        >
                            Clear Cache
                        </button>
                    </div>

                    <div
                        data-v2-diagnostics="true"
                        data-v2-diag-storage-mode={storageMode}
                        data-v2-diag-cache-epoch={snapshot.cacheEpoch}
                        data-v2-diag-window-epoch={snapshot.windowEpoch}
                        data-v2-diag-mode={snapshot.readingState.mode}
                        data-v2-diag-anchor-seq={snapshot.readingState.anchorMainSeq}
                        data-v2-diag-bottom-seq={snapshot.readingState.bottomVisibleBoundary.mainSeq}
                        data-v2-diag-unread={snapshot.unreadBelowCount}
                        data-v2-diag-has-older={snapshot.hasMoreOlder ? 'true' : 'false'}
                        data-v2-diag-has-newer={snapshot.hasMoreNewer ? 'true' : 'false'}
                        data-v2-diag-expanded={snapshot.expandedTurnIds.join(',')}
                        data-v2-diag-l2-count={snapshot.l2MainRowCount}
                        style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 10,
                            flexWrap: 'wrap',
                            padding: '5px 8px',
                            borderRadius: 6,
                            backgroundColor: isDark ? '#020617' : '#f8fafc',
                            border: `1px solid ${border}`,
                            fontSize: 11,
                            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                        }}
                    >
                        {diagItems.map(([label, value]) => (
                            <span key={label}>
                                <span style={{ color: textMuted }}>{label}=</span>
                                <strong>{String(value)}</strong>
                            </span>
                        ))}
                        {debugMetrics && (
                            <span>
                                <span style={{ color: textMuted }}>dist=</span>
                                <strong>{Math.round(debugMetrics.distanceFromBottomPx)}px</strong>
                                <span style={{ color: textMuted }}> mount=</span>
                                <strong>
                                    {debugMetrics.renderedCount}/{debugMetrics.totalItems}
                                </strong>
                            </span>
                        )}
                        {snapshot.lastError && (
                            <span data-v2-diag-error="true" style={{ color: '#dc2626' }}>
                                err={snapshot.lastError}
                            </span>
                        )}
                    </div>
                </header>

                {/* Main ChatListV2 Area (supports hidden/resizable host verification for P0-2 & P1-1) */}
                <main
                    style={{
                        flex: containerHeightPx == null ? 1 : '0 0 auto',
                        height: containerHeightPx != null ? containerHeightPx : undefined,
                        width: containerWidthPx != null ? containerWidthPx : undefined,
                        minHeight: 0,
                        display: listHidden ? 'none' : 'flex',
                        overflow: 'hidden',
                    }}
                >
                    <ChatListV2
                        store={activeStore}
                        showMinimap={showMinimap}
                        isDark={isDark}
                        onDebugMetrics={handleDebugMetrics}
                    />
                </main>

                {/* Bottom Composer + Compact Event Log */}
                <footer
                    style={{
                        backgroundColor: panelBg,
                        borderTop: `1px solid ${border}`,
                        padding: '8px 12px',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        flexShrink: 0,
                    }}
                >
                    <input
                        type="text"
                        data-v2-composer-input="true"
                        value={composerText}
                        onChange={(e) => setComposerText(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.shiftKey) {
                                e.preventDefault();
                                void handleSendNextMessage();
                            }
                        }}
                        placeholder="Send next user message (also collapses previous auto-expanded turn)..."
                        style={{
                            flex: 1,
                            border: `1px solid ${border}`,
                            backgroundColor: isDark ? '#020617' : '#ffffff',
                            color: textPrimary,
                            borderRadius: 8,
                            padding: '7px 10px',
                            fontSize: 13,
                        }}
                    />
                    <button
                        type="button"
                        data-v2-composer-send="true"
                        onClick={() => void handleSendNextMessage()}
                        style={{
                            border: 'none',
                            backgroundColor: '#2563eb',
                            color: '#ffffff',
                            borderRadius: 8,
                            padding: '7px 14px',
                            fontSize: 13,
                            fontWeight: 600,
                            cursor: 'pointer',
                        }}
                    >
                        Send
                    </button>
                    {eventLog[0] && (
                        <span
                            data-v2-last-log="true"
                            style={{
                                maxWidth: 360,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                                fontSize: 11,
                                color: textMuted,
                                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                            }}
                            title={eventLog.join('\n')}
                        >
                            {eventLog[0]}
                        </span>
                    )}
                </footer>
            </div>
        </>
    );
}
