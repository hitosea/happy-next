import * as React from 'react';
import {
    Keyboard,
    Platform,
    Pressable,
    ScrollView,
    StyleSheet,
    Text,
    TextInput,
    View,
} from 'react-native';
import { Stack, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { ChatListV2, type ChatListV2Ref } from '@/components/ChatListV2';
import { GlassSurface } from '@/components/GlassSurface';
import {
    COMPOSER_MARGIN,
    floatingComposerAvailable,
    floatingComposerScreenOptions,
} from '@/components/floatingComposer';
import { softHeaderOptions, useSoftHeaderInset } from '@/components/navigation/softHeader';
import type { ChatScrollAnchorDiagnostics } from '@/components/NativeChatScrollAnchorView';
import type { KeyboardDockDiagnostics } from '@/components/KeyboardDock';
import {
    buildBackground500UnreadScenario,
    buildCallbackRedactResetScenario,
    buildLong2000MainScenario,
    buildStreamingLargeTurnScenario,
    ChatListV2Store,
    decodeMockPayload,
    encodeMockPayload,
    InMemoryChatV2Repository,
    MOCK_NETWORK_PRESETS,
    MOCK_SCENARIO_CATALOG,
    RealWallClock,
    type Background500UnreadScenario,
    type CallbackRedactResetScenario,
    type ChatV2Repository,
    type Long2000MainScenario,
    type MockDecodedPayload,
    type MockNetworkPreset,
    type MockScenarioId,
    type StreamingLargeTurnScenario,
} from '@/sync/chatV2';

const DEV_ACCOUNT_KEY = 'dev-chat-v2-mock-account';

/** Dedicated SQLite DB name strictly isolated from default `happy-chat-v2-cache.db` (P0-6). */
export const DEV_MOCK_SQLITE_DB_NAME = 'happy-chat-v2-dev-mock.db';

const NETWORK_PRESET_IDS: readonly MockNetworkPreset[] = [
    'instant',
    'fast',
    'slow',
    'lossy_reorder',
    'offline',
    'http_503_retry',
    'first_expand_503',
    'commit_response_lost',
];

export function isChatV2DevMockEnabled(
    devFlag: boolean = typeof __DEV__ !== 'undefined' ? __DEV__ : false,
): boolean {
    return devFlag === true;
}

/**
 * Creates a strictly isolated Dev Mock repository:
 * - On Native (iOS / Android): `SQLiteChatV2Repository({ dbName: 'happy-chat-v2-dev-mock.db' })`
 *   (NEVER touches the default production `happy-chat-v2-cache.db`!)
 * - On non-Native (Web / test fallback): `InMemoryChatV2Repository`
 */
export function createDevMockRepository(options?: {
    platformOS?: string;
    loadNativeSqliteModule?: () => {
        SQLiteChatV2Repository?: new (opts?: { dbName?: string }) => ChatV2Repository;
    } | null;
}): {
    repository: ChatV2Repository;
    dbName: string;
    isolated: true;
} {
    const platformOS = options?.platformOS ?? Platform.OS;
    if (platformOS === 'ios' || platformOS === 'android') {
        try {
            const nativeModule = options?.loadNativeSqliteModule
                ? options.loadNativeSqliteModule()
                : (require('@/sync/chatV2/repository/v2Repository.native') as {
                      SQLiteChatV2Repository?: new (opts?: {
                          dbName?: string;
                      }) => ChatV2Repository;
                  });
            if (nativeModule?.SQLiteChatV2Repository) {
                return {
                    repository: new nativeModule.SQLiteChatV2Repository({
                        dbName: DEV_MOCK_SQLITE_DB_NAME,
                    }),
                    dbName: DEV_MOCK_SQLITE_DB_NAME,
                    isolated: true,
                };
            }
        } catch {
            // Fall through safely to in-memory repository when native sqlite is unavailable
        }
    }

    return {
        repository: new InMemoryChatV2Repository(),
        dbName: 'memory:dev-mock',
        isolated: true,
    };
}

let sharedDevMockRepoBundle: {
    repository: ChatV2Repository;
    dbName: string;
    isolated: true;
} | null = null;

function getSharedDevMockRepository(): {
    repository: ChatV2Repository;
    dbName: string;
    isolated: true;
} {
    if (!sharedDevMockRepoBundle) {
        sharedDevMockRepoBundle = createDevMockRepository();
    }
    return sharedDevMockRepoBundle;
}

type AnyScenarioBundle =
    | Long2000MainScenario
    | StreamingLargeTurnScenario
    | Background500UnreadScenario
    | CallbackRedactResetScenario;

interface ActiveMockInstance {
    readonly instanceKey: string;
    readonly scenarioId: MockScenarioId;
    readonly scenario: AnyScenarioBundle;
    readonly store: ChatListV2Store<MockDecodedPayload>;
    readonly repoDbName: string;
}

function createScenarioBundle(
    scenarioId: MockScenarioId,
    preset: MockNetworkPreset,
    suffix: string,
): AnyScenarioBundle {
    const clock = new RealWallClock();
    switch (scenarioId) {
        case 'long_2000_main':
            return buildLong2000MainScenario({
                sessionId: `mock_long_2000_${suffix}`,
                targetMainCount: 2000,
                processStepsPerTurn: 4,
                preset,
                clock,
            });
        case 'streaming_large_turn':
            return buildStreamingLargeTurnScenario({
                sessionId: `mock_stream_250_${suffix}`,
                stepCount: 250,
                preset,
                clock,
            });
        case 'background_500_unread':
            return buildBackground500UnreadScenario({
                sessionId: `mock_bg_500_${suffix}`,
                initialMessageCount: 60,
                wasAtBottomAtLeave: true,
                preset,
                clock,
            });
        case 'callback_redact_reset':
            return buildCallbackRedactResetScenario({
                sessionId: `mock_cb_reset_${suffix}`,
                preset,
                clock,
            });
    }
}

function createMockInstance(
    scenarioId: MockScenarioId,
    preset: MockNetworkPreset,
    seq: number,
): ActiveMockInstance {
    const suffix = `${seq}`;
    const scenario = createScenarioBundle(scenarioId, preset, suffix);
    const repoBundle = getSharedDevMockRepository();
    const store = new ChatListV2Store<MockDecodedPayload>({
        accountKey: DEV_ACCOUNT_KEY,
        sessionId: scenario.sessionId,
        remote: scenario.remote,
        repository: repoBundle.repository,
        decrypt: decodeMockPayload,
        pageSize: 50,
        l2MaxRows: 250,
        processPageSize: 100,
        processL2MaxRowsPerTurn: 200,
        initialOnline: preset !== 'offline',
    });
    return {
        instanceKey: `${scenarioId}-${suffix}`,
        scenarioId,
        scenario,
        store,
        repoDbName: repoBundle.dbName,
    };
}

function parseInitialScenario(raw: unknown): MockScenarioId {
    const candidate = Array.isArray(raw) ? raw[0] : raw;
    if (
        candidate === 'long_2000_main' ||
        candidate === 'streaming_large_turn' ||
        candidate === 'background_500_unread' ||
        candidate === 'callback_redact_reset'
    ) {
        return candidate;
    }
    return 'long_2000_main';
}

function parseInitialPreset(raw: unknown): MockNetworkPreset {
    const candidate = Array.isArray(raw) ? raw[0] : raw;
    if (typeof candidate === 'string' && candidate in MOCK_NETWORK_PRESETS) {
        return candidate as MockNetworkPreset;
    }
    return 'fast';
}

/**
 * Production-safe gate (P0-6): NEVER initializes Mock Store, Scenario Builders, or SQLite DB
 * when `__DEV__` is false!
 */
export default function ChatV2MockScreen() {
    if (!isChatV2DevMockEnabled()) {
        return (
            <View testID="chat-v2-mock-disabled" style={styles.disabledContainer}>
                <Stack.Screen options={{ headerTitle: 'ChatList V2 Mock' }} />
                <Text style={styles.disabledTitle}>Development Harness Unavailable</Text>
                <Text style={styles.disabledSubtitle}>
                    ChatList V2 Mock is only enabled in development builds.
                </Text>
            </View>
        );
    }

    return <ChatV2MockHarness />;
}

function ChatV2MockHarness() {
    const params = useLocalSearchParams<{ scenario?: string; preset?: string; hud?: string }>();
    const { theme } = useUnistyles();
    const isDark = theme.dark;
    const softHeaderInset = useSoftHeaderInset();

    const instanceSeqRef = React.useRef(1);
    const [scenarioId, setScenarioId] = React.useState<MockScenarioId>(() =>
        parseInitialScenario(params.scenario),
    );
    const [preset, setPreset] = React.useState<MockNetworkPreset>(() =>
        parseInitialPreset(params.preset),
    );
    const [active, setActive] = React.useState<ActiveMockInstance>(() =>
        createMockInstance(
            parseInitialScenario(params.scenario),
            parseInitialPreset(params.preset),
            1,
        ),
    );
    const [mountKey, setMountKey] = React.useState(1);
    const [hudExpanded, setHudExpanded] = React.useState(() => params.hud !== '0');
    const [showDock, setShowDock] = React.useState(true);
    const [minimapVisible, setMinimapVisible] = React.useState(false);
    const [wsDisconnected, setWsDisconnected] = React.useState(false);
    const [autoStreaming, setAutoStreaming] = React.useState(false);
    const [composerText, setComposerText] = React.useState('');
    const [statusNote, setStatusNote] = React.useState<string>('Ready');
    const [hudHeight, setHudHeight] = React.useState(0);
    const [nativeDiag, setNativeDiag] = React.useState<ChatScrollAnchorDiagnostics | null>(null);
    const [dockDiag, setDockDiag] = React.useState<KeyboardDockDiagnostics | null>(null);

    const listRef = React.useRef<ChatListV2Ref>(null);
    const inputRef = React.useRef<TextInput>(null);
    const sendSeqRef = React.useRef(1);

    const snapshot = React.useSyncExternalStore(
        active.store.subscribe,
        active.store.getSnapshot,
        active.store.getSnapshot,
    );

    // Dispose old store cleanly when switching instances
    const prevStoreRef = React.useRef<ChatListV2Store<MockDecodedPayload> | null>(null);
    React.useEffect(() => {
        const prev = prevStoreRef.current;
        if (prev && prev !== active.store) {
            prev.dispose();
        }
        prevStoreRef.current = active.store;
    }, [active.store]);

    React.useEffect(() => {
        return () => {
            prevStoreRef.current?.dispose();
        };
    }, []);

    // Switch scenario
    const handleSelectScenario = React.useCallback(
        (nextScenario: MockScenarioId) => {
            setAutoStreaming(false);
            setWsDisconnected(false);
            setMinimapVisible(false);
            setScenarioId(nextScenario);
            const nextSeq = ++instanceSeqRef.current;
            const nextInstance = createMockInstance(nextScenario, preset, nextSeq);
            setActive(nextInstance);
            setMountKey((k) => k + 1);
            setStatusNote(`Switched scenario -> ${nextScenario}`);
        },
        [preset],
    );

    // Switch network preset live without destroying current store
    const handleSelectPreset = React.useCallback(
        (nextPreset: MockNetworkPreset) => {
            setPreset(nextPreset);
            active.scenario.remote.setPreset(nextPreset);
            const isOnline = nextPreset !== 'offline';
            setWsDisconnected(!isOnline);
            void active.store.setOnline(isOnline).catch((err) => {
                setStatusNote(
                    `Preset ${nextPreset} sync notice: ${err instanceof Error ? err.message : String(err)}`,
                );
            });
            setStatusNote(`Network preset -> ${nextPreset}`);
        },
        [active],
    );

    // Refresh native & KeyboardDock diagnostics periodically and on demand
    const refreshDiagnostics = React.useCallback(async () => {
        const [nDiag, dDiag] = await Promise.all([
            listRef.current?.getNativeDiagnostics() ?? Promise.resolve(null),
            listRef.current?.getDockDiagnostics() ?? Promise.resolve(null),
        ]);
        if (nDiag) setNativeDiag(nDiag);
        setDockDiag(dDiag);
    }, []);

    React.useEffect(() => {
        const timer = setInterval(() => {
            void refreshDiagnostics();
        }, 700);
        return () => clearInterval(timer);
    }, [refreshDiagnostics]);

    // Auto streaming interval for `streaming_large_turn`
    React.useEffect(() => {
        if (!autoStreaming || active.scenario.id !== 'streaming_large_turn') return;
        const streamScenario = active.scenario;
        const timer = setInterval(() => {
            streamScenario.emitNextStreamDelta();
        }, 240);
        return () => clearInterval(timer);
    }, [autoStreaming, active]);

    // Stress Actions
    const handleToggleWs = React.useCallback(async () => {
        if (!wsDisconnected) {
            active.scenario.remote.simulateWsDisconnect();
            setWsDisconnected(true);
            setStatusNote('WS disconnected (simulated)');
        } else {
            active.scenario.remote.simulateWsReconnect();
            setWsDisconnected(false);
            try {
                await active.store.setOnline(true);
                await active.store.reconnectAndReconcile();
                setStatusNote('WS reconnected & reconciled');
            } catch (err) {
                setStatusNote(
                    `Reconnect retryable error: ${err instanceof Error ? err.message : String(err)}`,
                );
            }
        }
    }, [wsDisconnected, active]);

    const handleInject503 = React.useCallback(() => {
        active.scenario.remote.injectNextError('any', 'http_503', 1);
        setStatusNote('Injected next HTTP 503 fault');
    }, [active]);

    const handleBackground500Unread = React.useCallback(async () => {
        const server = active.scenario.server;
        const sessId = active.scenario.sessionId;
        if (active.scenario.id === 'background_500_unread') {
            const res = active.scenario.appendBackgroundMessages(500);
            setStatusNote(
                `Appended +${res.addedCount} unread (latest=#${res.newLatestMainSeq}, readable=${res.newTotalReadable})`,
            );
            return;
        }
        const now = Date.now();
        for (let i = 1; i <= 500; i++) {
            const tag = `${now}_${i}`;
            server.executeCommand({
                sessionId: sessId,
                operationId: `op_dev_bg_${tag}`,
                issuedAt: now + i,
                domain: 'client',
                type: 'SendUserMessage',
                localId: `loc_dev_bg_${tag}`,
                mainId: `m_dev_bg_${tag}`,
                content: encodeMockPayload({
                    kind: 'markdown',
                    text: `Background unread burst #${i}/500`,
                }),
            });
        }
        const wm = server.getSessionWatermark();
        setStatusNote(`Burst +500 unread -> latest=#${wm.mainLatestSeq}, readable=${wm.totalReadable}`);
    }, [active]);

    // S1: Pure leave + reopen (+0 new messages) using ONLY ChatListV2's own persisted reading state
    const handleReopenZeroUnread = React.useCallback(() => {
        const snap = active.store.getSnapshot();
        active.store.onSessionLifecycle('navigate_away');
        setMountKey((k) => k + 1);
        setStatusNote(
            `Reopen +0 from persisted top=#${snap.readingState.anchorMainSeq} bot=#${snap.readingState.bottomVisibleBoundary.mainSeq} mode=${snap.readingState.mode}`,
        );
    }, [active]);

    // P0-2 / R4 / S1: Leave + inject +500 background messages + reopen using real persisted distinct top/bottom!
    const handleBackground500Reopen = React.useCallback(async () => {
        const snap = active.store.getSnapshot();
        active.store.onSessionLifecycle('navigate_away');
        await handleBackground500Unread();
        setMountKey((k) => k + 1);
        setStatusNote(
            `Bg+500 Reopen from top=#${snap.readingState.anchorMainSeq} bot=#${snap.readingState.bottomVisibleBoundary.mainSeq}`,
        );
    }, [active, handleBackground500Unread]);

    const handleEmitStreamDelta = React.useCallback(() => {
        if (active.scenario.id !== 'streaming_large_turn') {
            setStatusNote('Switch to Stream 250 scenario for live deltas');
            return;
        }
        const d = active.scenario.emitNextStreamDelta();
        setStatusNote(`Emitted delta e${d.triplet.streamEpoch}:d${d.triplet.deltaSeq}`);
    }, [active]);

    const handleAppendProcessStep = React.useCallback(() => {
        if (active.scenario.id !== 'streaming_large_turn') {
            setStatusNote('Switch to Stream 250 scenario to append step');
            return;
        }
        active.scenario.appendNextProcessStep();
        setStatusNote('Appended live process step');
    }, [active]);

    const handleFinalizeActiveTurn = React.useCallback(() => {
        if (active.scenario.id !== 'streaming_large_turn') return;
        setAutoStreaming(false);
        active.scenario.finalizeActiveTurn();
        setStatusNote('Finalized active streaming turn (should stay expanded!)');
    }, [active]);

    const handleTriggerSnapshotReset = React.useCallback(async () => {
        if (active.scenario.id !== 'callback_redact_reset') {
            setStatusNote('Switch to CB/Redact scenario for snapshot reset');
            return;
        }
        const info = active.scenario.triggerSnapshotReset(5);
        try {
            await active.store.reconnectAndReconcile();
            setStatusNote(
                `Triggered snapshot reset (minRetained=${info.minRetainedChangeSeq}, latest=#${info.latestMainSeq})`,
            );
        } catch (err) {
            setStatusNote(
                `Snapshot reset notice: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }, [active]);

    const handleJumpLandmarkOrSeq = React.useCallback(async () => {
        const lms = active.store.getSnapshot().landmarks;
        const targetSeq =
            lms.length > 0
                ? lms[Math.floor(lms.length / 4)].mainSeq
                : Math.max(1, Math.min(100, active.store.getSnapshot().latestMainSeq));
        await listRef.current?.jumpToMainSeq(targetSeq);
        await refreshDiagnostics();
        setStatusNote(
            `Same-commit jumpToMainSeq(#${targetSeq}) -> wE=${active.store.getSnapshot().windowEpoch}`,
        );
    }, [active, refreshDiagnostics]);

    const handleRapidRemountBurst = React.useCallback(async () => {
        setStatusNote('Running 3x rapid session switch & remount burst...');
        const cycle: MockScenarioId[] = [
            'streaming_large_turn',
            'background_500_unread',
            scenarioId,
        ];
        for (const id of cycle) {
            const nextSeq = ++instanceSeqRef.current;
            setActive(createMockInstance(id, preset, nextSeq));
            setMountKey((k) => k + 1);
            await new Promise((r) => setTimeout(r, 120));
        }
        await new Promise((r) => setTimeout(r, 250));
        await refreshDiagnostics();
        setStatusNote('3x rapid session switch/remount completed — check dock & delegate diag');
    }, [scenarioId, preset, refreshDiagnostics]);

    const handleClearCache = React.useCallback(async () => {
        try {
            const nextEpoch = await active.store.clearAllV2Caches({ reloadIfOpen: true });
            await refreshDiagnostics();
            setStatusNote(`Cleared dev-mock cache -> cacheEpoch=${nextEpoch}`);
        } catch (err) {
            setStatusNote(
                `Clear cache notice: ${err instanceof Error ? err.message : String(err)}`,
            );
        }
    }, [active, refreshDiagnostics]);

    const handleSendMessage = React.useCallback(async () => {
        const trimmed = composerText.trim();
        if (!trimmed) return;
        const seq = ++sendSeqRef.current;
        setComposerText('');
        try {
            await active.store.sendUserMessage({
                operationId: `op_dev_send_${Date.now()}_${seq}`,
                localId: `loc_dev_send_${Date.now()}_${seq}`,
                content: encodeMockPayload({
                    kind: 'markdown',
                    text: trimmed,
                }),
            });
            setStatusNote(`Sent user message #${seq} (auto-expanded old turn suppressed)`);
        } catch (err) {
            setStatusNote(`Send failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }, [composerText, active]);

    const runtimeMetrics = listRef.current?.getRuntimeMetrics();

    const composerElement = showDock ? (
        <View style={styles.composerOuter}>
            <GlassSurface
                glass={floatingComposerAvailable}
                style={[
                    styles.composerCard,
                    !floatingComposerAvailable &&
                        (isDark ? styles.composerCardFallbackDark : styles.composerCardFallback),
                ]}
            >
                <TextInput
                    ref={inputRef}
                    testID="chat-v2-mock-input"
                    value={composerText}
                    onChangeText={setComposerText}
                    onSubmitEditing={() => void handleSendMessage()}
                    placeholder="Send message to ChatListV2..."
                    placeholderTextColor="#8E8E93"
                    returnKeyType="send"
                    style={[
                        styles.composerInput,
                        isDark && styles.textDark,
                        floatingComposerAvailable && styles.composerInputOnGlass,
                    ]}
                />
                <Pressable
                    testID="chat-v2-mock-send"
                    onPress={() => void handleSendMessage()}
                    style={styles.sendButton}
                >
                    <Ionicons name="arrow-up" size={18} color="#FFFFFF" />
                </Pressable>
            </GlassSurface>
        </View>
    ) : null;

    return (
        <View style={[styles.screen, isDark && styles.screenDark]}>
            <Stack.Screen
                options={{
                    ...softHeaderOptions,
                    ...floatingComposerScreenOptions,
                    headerTitle: 'ChatList V2 Mock',
                }}
            />

            {/* Main Route-C ChatListV2 */}
            <ChatListV2
                key={`${active.instanceKey}-${mountKey}`}
                ref={listRef}
                store={active.store}
                composer={composerElement}
                floatingComposer={floatingComposerAvailable}
                topInset={hudHeight > 0 ? hudHeight + 6 : 8}
                minimapVisible={minimapVisible}
                onMinimapVisibleChange={setMinimapVisible}
                dark={isDark}
                onAnchorSettled={(ev) => {
                    setStatusNote(
                        `Anchor settled (${ev.reason}): item=${ev.itemId} err=${ev.errorPx.toFixed(2)}px passes=${ev.layoutPasses}`,
                    );
                }}
                onRespondCardError={(err) => {
                    setStatusNote(`Card error: ${err instanceof Error ? err.message : String(err)}`);
                }}
                onPaginationError={(dir, err) => {
                    setStatusNote(
                        `Page ${dir} error: ${err instanceof Error ? err.message : String(err)}`,
                    );
                }}
            />

            {/* Collapsible Top HUD + Live Diagnostics Overlay */}
            <View
                pointerEvents="box-none"
                style={[styles.hudOverlay, { top: softHeaderInset }]}
                onLayout={(e) => {
                    const h = Math.round(e.nativeEvent.layout.height);
                    if (Math.abs(h - hudHeight) > 2) {
                        setHudHeight(h);
                    }
                }}
            >
                <View style={[styles.hudCard, isDark && styles.hudCardDark]}>
                    <View style={styles.hudTopRow}>
                        <Text
                            testID="chat-v2-hud-summary"
                            style={[styles.hudSummaryText, isDark && styles.textDark]}
                            numberOfLines={1}
                        >
                            {snapshot.readingState.mode} · v={snapshot.unreadBelowCount}(
                            {snapshot.unreadBadgeLabel ?? '0'}) · cE={snapshot.cacheEpoch} wE=
                            {snapshot.windowEpoch} · L2={snapshot.l2MainRowCount} L3=
                            {runtimeMetrics?.mountedCount ?? 0}/{snapshot.items.length}
                        </Text>
                        <Pressable
                            testID="chat-v2-hud-toggle"
                            onPress={() => setHudExpanded((v) => !v)}
                            style={styles.hudToggleBtn}
                        >
                            <Text style={styles.hudToggleText}>
                                {hudExpanded ? 'Hide HUD' : 'Show HUD'}
                            </Text>
                        </Pressable>
                    </View>

                    {hudExpanded ? (
                        <View style={styles.hudBody}>
                            {/* 4 Scenarios */}
                            <ScrollView
                                horizontal
                                scrollsToTop={false}
                                showsHorizontalScrollIndicator={false}
                                style={styles.chipScroll}
                                contentContainerStyle={styles.chipRow}
                            >
                                {MOCK_SCENARIO_CATALOG.map((sc) => {
                                    const selected = sc.id === scenarioId;
                                    return (
                                        <Pressable
                                            key={sc.id}
                                            testID={`chat-v2-scenario-${sc.id}`}
                                            onPress={() => handleSelectScenario(sc.id)}
                                            style={[
                                                styles.chip,
                                                isDark && styles.chipDark,
                                                selected && styles.chipSelected,
                                            ]}
                                        >
                                            <Text
                                                style={[
                                                    styles.chipText,
                                                    isDark && styles.textDark,
                                                    selected && styles.chipTextSelected,
                                                ]}
                                            >
                                                {sc.id}
                                            </Text>
                                        </Pressable>
                                    );
                                })}
                            </ScrollView>

                            {/* 8 Network Presets */}
                            <ScrollView
                                horizontal
                                scrollsToTop={false}
                                showsHorizontalScrollIndicator={false}
                                style={styles.chipScroll}
                                contentContainerStyle={styles.chipRow}
                            >
                                {NETWORK_PRESET_IDS.map((p) => {
                                    const selected = p === preset;
                                    return (
                                        <Pressable
                                            key={p}
                                            testID={`chat-v2-preset-${p}`}
                                            onPress={() => handleSelectPreset(p)}
                                            style={[
                                                styles.chip,
                                                isDark && styles.chipDark,
                                                selected && styles.chipPresetSelected,
                                            ]}
                                        >
                                            <Text
                                                style={[
                                                    styles.chipText,
                                                    isDark && styles.textDark,
                                                    selected && styles.chipTextSelected,
                                                ]}
                                            >
                                                {p}
                                            </Text>
                                        </Pressable>
                                    );
                                })}
                            </ScrollView>

                            {/* Quick Stress Actions */}
                            <ScrollView
                                horizontal
                                scrollsToTop={false}
                                showsHorizontalScrollIndicator={false}
                                style={styles.chipScroll}
                                contentContainerStyle={styles.chipRow}
                            >
                                <Pressable
                                    testID="chat-v2-action-ws"
                                    onPress={() => void handleToggleWs()}
                                    style={[
                                        styles.actionChip,
                                        wsDisconnected && styles.actionChipWarn,
                                    ]}
                                >
                                    <Text style={styles.actionChipText}>
                                        {wsDisconnected ? 'WS Reconn' : 'WS Disc'}
                                    </Text>
                                </Pressable>
                                <Pressable
                                    testID="chat-v2-action-503"
                                    onPress={handleInject503}
                                    style={styles.actionChip}
                                >
                                    <Text style={styles.actionChipText}>Inj 503</Text>
                                </Pressable>
                                <Pressable
                                    testID="chat-v2-action-bg500"
                                    onPress={() => void handleBackground500Unread()}
                                    style={styles.actionChip}
                                >
                                    <Text style={styles.actionChipText}>+500 Unread</Text>
                                </Pressable>
                                <Pressable
                                    testID="chat-v2-action-reopen-zero"
                                    onPress={handleReopenZeroUnread}
                                    style={styles.actionChip}
                                >
                                    <Text style={styles.actionChipText}>Reopen +0</Text>
                                </Pressable>
                                <Pressable
                                    testID="chat-v2-action-bg500-reopen"
                                    onPress={() => void handleBackground500Reopen()}
                                    style={styles.actionChip}
                                >
                                    <Text style={styles.actionChipText}>Bg+500 Reopen</Text>
                                </Pressable>
                                <Pressable
                                    testID="chat-v2-action-jump"
                                    onPress={() => void handleJumpLandmarkOrSeq()}
                                    style={styles.actionChip}
                                >
                                    <Text style={styles.actionChipText}>Jump LM</Text>
                                </Pressable>
                                <Pressable
                                    testID="chat-v2-action-minimap"
                                    onPress={() => setMinimapVisible((v) => !v)}
                                    style={styles.actionChip}
                                >
                                    <Text style={styles.actionChipText}>
                                        Minimap ({snapshot.landmarks.length})
                                    </Text>
                                </Pressable>
                                <Pressable
                                    testID="chat-v2-action-remount"
                                    onPress={() => void handleRapidRemountBurst()}
                                    style={styles.actionChip}
                                >
                                    <Text style={styles.actionChipText}>Remount x3</Text>
                                </Pressable>
                                <Pressable
                                    testID="chat-v2-action-clear-cache"
                                    onPress={() => void handleClearCache()}
                                    style={[styles.actionChip, styles.actionChipDanger]}
                                >
                                    <Text style={styles.actionChipText}>Clear Cache</Text>
                                </Pressable>
                                <Pressable
                                    testID="chat-v2-action-dock"
                                    onPress={() => setShowDock((v) => !v)}
                                    style={styles.actionChip}
                                >
                                    <Text style={styles.actionChipText}>
                                        {showDock ? 'Hide Dock' : 'Show Dock'}
                                    </Text>
                                </Pressable>
                                <Pressable
                                    testID="chat-v2-action-keyboard"
                                    onPress={() => {
                                        if (inputRef.current?.isFocused()) {
                                            Keyboard.dismiss();
                                        } else {
                                            inputRef.current?.focus();
                                        }
                                    }}
                                    style={styles.actionChip}
                                >
                                    <Text style={styles.actionChipText}>KB Toggle</Text>
                                </Pressable>
                                {scenarioId === 'streaming_large_turn' ? (
                                    <>
                                        <Pressable
                                            testID="chat-v2-action-delta"
                                            onPress={handleEmitStreamDelta}
                                            style={styles.actionChip}
                                        >
                                            <Text style={styles.actionChipText}>Stream Δ</Text>
                                        </Pressable>
                                        <Pressable
                                            testID="chat-v2-action-autostream"
                                            onPress={() => setAutoStreaming((v) => !v)}
                                            style={[
                                                styles.actionChip,
                                                autoStreaming && styles.actionChipSuccess,
                                            ]}
                                        >
                                            <Text style={styles.actionChipText}>
                                                {autoStreaming ? 'Stop Stream' : 'Auto Stream'}
                                            </Text>
                                        </Pressable>
                                        <Pressable
                                            testID="chat-v2-action-step"
                                            onPress={handleAppendProcessStep}
                                            style={styles.actionChip}
                                        >
                                            <Text style={styles.actionChipText}>+Step</Text>
                                        </Pressable>
                                        <Pressable
                                            testID="chat-v2-action-finalize"
                                            onPress={handleFinalizeActiveTurn}
                                            style={styles.actionChip}
                                        >
                                            <Text style={styles.actionChipText}>Finalize</Text>
                                        </Pressable>
                                    </>
                                ) : null}
                                {scenarioId === 'callback_redact_reset' ? (
                                    <Pressable
                                        testID="chat-v2-action-reset"
                                        onPress={() => void handleTriggerSnapshotReset()}
                                        style={styles.actionChip}
                                    >
                                        <Text style={styles.actionChipText}>Snap Reset</Text>
                                    </Pressable>
                                ) : null}
                                <Pressable
                                    testID="chat-v2-action-diag"
                                    onPress={() => void refreshDiagnostics()}
                                    style={styles.actionChip}
                                >
                                    <Text style={styles.actionChipText}>Diag</Text>
                                </Pressable>
                            </ScrollView>

                            {/* Live Native & StateMachine Diagnostics */}
                            <View
                                testID="chat-v2-diag-box"
                                style={[styles.diagBox, isDark && styles.diagBoxDark]}
                            >
                                <Text style={[styles.diagLine, isDark && styles.subtextDark]}>
                                    Native: {nativeDiag?.route ?? 'loading'} · att=
                                    {String(nativeDiag?.attachedScrollView ?? false)} · delReg=
                                    {String(nativeDiag?.delegateRegistered ?? 'n/a')}(
                                    {nativeDiag?.delegateRegistrationMode ?? '-'}) · drag=
                                    {nativeDiag?.willBeginDraggingCount ?? 0} · comp=
                                    {nativeDiag?.totalCompensations ?? 0}
                                </Text>
                                <Text style={[styles.diagLine, isDark && styles.subtextDark]}>
                                    Dock:{' '}
                                    {dockDiag
                                        ? `${dockDiag.attached}(${dockDiag.matchMode})`
                                        : Platform.OS === 'ios'
                                          ? 'n/a'
                                          : 'android-ime'}{' '}
                                    · DB={active.repoDbName} · top=#
                                    {snapshot.readingState.anchorMainSeq} bot=#
                                    {snapshot.readingState.bottomVisibleBoundary.mainSeq} · sf=
                                    {String(snapshot.firstStableFrameNotified)} · exp=
                                    {snapshot.expandedTurnIds.length}
                                </Text>
                                <Text
                                    testID="chat-v2-status-note"
                                    style={[styles.diagStatus, isDark && styles.textDark]}
                                    numberOfLines={1}
                                >
                                    {snapshot.lastError ? `ERR: ${snapshot.lastError}` : statusNote}
                                </Text>
                            </View>
                        </View>
                    ) : null}
                </View>
            </View>
        </View>
    );
}

const styles = StyleSheet.create({
    disabledContainer: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
        gap: 8,
    },
    disabledTitle: {
        fontSize: 16,
        fontWeight: '700',
        color: '#1C1C1E',
    },
    disabledSubtitle: {
        fontSize: 13,
        color: '#636366',
        textAlign: 'center',
    },
    screen: {
        flex: 1,
        backgroundColor: '#F2F2F7',
    },
    screenDark: {
        backgroundColor: '#000000',
    },
    textDark: {
        color: '#F2F2F7',
    },
    subtextDark: {
        color: '#AEAEB2',
    },
    hudOverlay: {
        position: 'absolute',
        left: 8,
        right: 8,
        zIndex: 40,
    },
    hudCard: {
        borderRadius: 14,
        paddingHorizontal: 10,
        paddingVertical: 8,
        backgroundColor: 'rgba(255,255,255,0.92)',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(60,60,67,0.18)',
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 3 },
        shadowOpacity: 0.1,
        shadowRadius: 8,
        elevation: 5,
        gap: 6,
    },
    hudCardDark: {
        backgroundColor: 'rgba(28,28,30,0.92)',
        borderColor: 'rgba(255,255,255,0.18)',
    },
    hudTopRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    hudSummaryText: {
        flex: 1,
        fontSize: 11,
        fontWeight: '700',
        color: '#1C1C1E',
    },
    hudToggleBtn: {
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 8,
        backgroundColor: 'rgba(0,122,255,0.14)',
    },
    hudToggleText: {
        fontSize: 11,
        fontWeight: '700',
        color: '#007AFF',
    },
    hudBody: {
        gap: 6,
    },
    chipScroll: {
        flexGrow: 0,
        flexShrink: 0,
    },
    chipRow: {
        gap: 6,
        paddingVertical: 1,
    },
    chip: {
        paddingHorizontal: 9,
        paddingVertical: 4,
        borderRadius: 10,
        backgroundColor: 'rgba(142,142,147,0.14)',
    },
    chipDark: {
        backgroundColor: 'rgba(255,255,255,0.12)',
    },
    chipSelected: {
        backgroundColor: '#007AFF',
    },
    chipPresetSelected: {
        backgroundColor: '#5856D6',
    },
    chipText: {
        fontSize: 11,
        fontWeight: '600',
        color: '#1C1C1E',
    },
    chipTextSelected: {
        color: '#FFFFFF',
    },
    actionChip: {
        paddingHorizontal: 9,
        paddingVertical: 5,
        borderRadius: 10,
        backgroundColor: '#1C1C1E',
    },
    actionChipWarn: {
        backgroundColor: '#FF9500',
    },
    actionChipDanger: {
        backgroundColor: '#FF3B30',
    },
    actionChipSuccess: {
        backgroundColor: '#34C759',
    },
    actionChipText: {
        fontSize: 11,
        fontWeight: '700',
        color: '#FFFFFF',
    },
    diagBox: {
        paddingHorizontal: 8,
        paddingVertical: 6,
        borderRadius: 8,
        backgroundColor: 'rgba(142,142,147,0.10)',
        gap: 2,
    },
    diagBoxDark: {
        backgroundColor: 'rgba(255,255,255,0.08)',
    },
    diagLine: {
        fontSize: 10,
        fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
        color: '#3A3A3C',
    },
    diagStatus: {
        fontSize: 10,
        fontWeight: '600',
        color: '#007AFF',
    },
    composerOuter: {
        paddingTop: 6,
        paddingHorizontal: 12,
        paddingBottom: COMPOSER_MARGIN,
    },
    composerCard: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        padding: 6,
        borderRadius: 26,
        overflow: 'hidden',
    },
    composerCardFallback: {
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(198,198,200,0.8)',
        backgroundColor: 'rgba(255,255,255,0.92)',
    },
    composerCardFallbackDark: {
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(255,255,255,0.18)',
        backgroundColor: 'rgba(28,28,30,0.94)',
    },
    composerInput: {
        flex: 1,
        minHeight: 38,
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 19,
        backgroundColor: '#FFFFFF',
        color: '#1C1C1E',
        fontSize: 14,
    },
    composerInputOnGlass: {
        backgroundColor: 'transparent',
    },
    sendButton: {
        width: 36,
        height: 36,
        borderRadius: 18,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: '#007AFF',
    },
});
