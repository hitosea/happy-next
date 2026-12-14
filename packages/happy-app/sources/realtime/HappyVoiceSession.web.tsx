import React, { useEffect, useRef } from 'react';
import VERTC, { ConnectionState, MediaType, RoomProfileType, type IRTCEngine } from '@volcengine/rtc';
import {
    registerVoiceSession,
    getCurrentRealtimeSessionId,
    getSessionVersion,
    setRealtimeStatusIfCurrent,
    setRealtimeModeIfCurrent,
    markRealtimeSessionFailed,
} from './RealtimeSession';
import { storage, getSession } from '@/sync/storage';
import { getSessionName } from '@/utils/sessionUtils';
import { getCurrentLanguage } from '@/text';
import { startHappyVoiceSession, stopHappyVoiceSession } from '@/sync/apiHappyVoice';
import { getWelcomeMessage } from '@/sync/voiceConfig';
import type { VoiceSession, VoiceSessionConfig } from './types';
import { serializeHappyVoiceContext } from './HappyVoiceContextSerializer';
import { buildAgentCommand, parseAgentMessage } from './happyVoiceProtocol';
import { runFunctionCall } from './realtimeFunctionCall';
import { handleHappyVoiceNotify, resetHappyVoiceRelay } from './happyVoiceRelay';
import {
    finalizePendingUserSubtitles,
    recordVoiceDebug,
    recordVoiceSubtitle,
    reportLocalAudioActivity,
    resetUserSpeaking,
    startVoiceTranscript,
} from './voiceTranscriptStore';

let engine: IRTCEngine | null = null;
let activeGatewaySessionId: string | null = null;
let activeAgentUid: string | null = null;
let activeVersion: number = 0;
let thinkingTimeoutId: ReturnType<typeof setTimeout> | null = null;
const THINKING_TIMEOUT_MS = 15000;

function clearThinkingTimeout() {
    if (thinkingTimeoutId) {
        clearTimeout(thinkingTimeoutId);
        thinkingTimeoutId = null;
    }
}

async function teardownLocalEngine(localEngine: IRTCEngine | null) {
    if (!localEngine) return;
    try {
        await localEngine.stopAudioCapture().catch(() => {});
        await localEngine.leaveRoom().catch(() => {});
        VERTC.destroyEngine(localEngine);
    } catch (error) {
        console.warn('[HappyVoice] teardown failed:', error);
    }
}

async function teardownEngine() {
    clearThinkingTimeout();
    resetUserSpeaking();
    const current = engine;
    engine = null;
    await teardownLocalEngine(current);
}

function stopGatewaySessionBestEffort(gatewaySessionId: string | null) {
    if (!gatewaySessionId) return;
    stopHappyVoiceSession(gatewaySessionId).catch((error) => {
        console.warn('[HappyVoice] Failed to stop gateway session:', error);
    });
}

function resolveBoundSessionContext(fallbackId?: string | null): { sessionId: string | null; sessionName: string | null } {
    const sid = getCurrentRealtimeSessionId() ?? fallbackId ?? null;
    if (!sid) return { sessionId: null, sessionName: null };
    const session = getSession(sid);
    return { sessionId: sid, sessionName: session ? getSessionName(session) : sid };
}

function handleUnexpectedDisconnect(version: number, reason: string) {
    if (version !== getSessionVersion()) return;
    console.error('[HappyVoice] Session disconnected unexpectedly:', reason);
    finalizePendingUserSubtitles();
    recordVoiceDebug(`Disconnected: ${reason}`, true);
    const gatewaySessionId = activeGatewaySessionId;
    activeGatewaySessionId = null;
    activeAgentUid = null;
    resetHappyVoiceRelay();
    void teardownEngine();
    stopGatewaySessionBestEffort(gatewaySessionId);
    markRealtimeSessionFailed(version);
}

/** Send a control command to the agent (interrupt / ExternalTextToSpeech / ExternalTextToLLM). */
function sendAgentCommand(command: string, message: string) {
    if (!engine || !activeAgentUid) return;
    try {
        engine.sendUserBinaryMessage(activeAgentUid, buildAgentCommand(command, message));
    } catch (error) {
        console.warn('[HappyVoice] sendAgentCommand failed:', error);
    }
}

class HappyVoiceSessionImpl implements VoiceSession {
    async startSession(config: VoiceSessionConfig): Promise<void> {
        const version = getSessionVersion();
        let startedGatewaySessionId: string | null = null;
        let nextEngine: IRTCEngine | null = null;

        try {
            setRealtimeStatusIfCurrent(version, 'connecting');
            await teardownEngine();
            resetHappyVoiceRelay(config.sessionId);
            const initialCtx = resolveBoundSessionContext(config.sessionId);
            startVoiceTranscript(initialCtx.sessionId, initialCtx.sessionName);
            recordVoiceDebug('Starting voice session…');

            const language = storage.getState().settings.voiceAssistantLanguage || getCurrentLanguage();
            const initialContextPayload = config.initialContext
                ? serializeHappyVoiceContext(config.initialContext)
                : undefined;
            const welcomeMessage = getWelcomeMessage();

            const start = await startHappyVoiceSession(
                config.sessionId,
                initialContextPayload,
                language,
                welcomeMessage,
            );
            startedGatewaySessionId = start.gatewaySessionId;
            recordVoiceDebug(`Gateway ready · room=${start.roomId}`);

            if (version !== getSessionVersion()) {
                stopGatewaySessionBestEffort(startedGatewaySessionId);
                return;
            }

            nextEngine = VERTC.createEngine(start.appId);

            nextEngine.on(VERTC.events.onError, (e) => console.error('[HappyVoice] RTC error:', e));

            nextEngine.on(VERTC.events.onUserLeave, (e) => {
                if (version !== getSessionVersion()) return;
                if (e?.userInfo?.userId === start.agentUid) {
                    handleUnexpectedDisconnect(version, `agent left room (reason=${e.reason})`);
                }
            });

            nextEngine.on(VERTC.events.onConnectionStateChanged, (e) => {
                if (version !== getSessionVersion()) return;
                if (e?.state === ConnectionState.CONNECTION_STATE_LOST) {
                    handleUnexpectedDisconnect(version, 'connection lost');
                }
            });

            nextEngine.on(VERTC.events.onRoomBinaryMessageReceived, (e: { userId: string; message: ArrayBuffer }) => {
                if (version !== getSessionVersion()) return;
                const event = parseAgentMessage(e.message);
                if (!event) return;
                if (event.kind === 'tool') {
                    void runFunctionCall(event.payload, (buf) => {
                        if (version === getSessionVersion() && engine && activeAgentUid) {
                            engine.sendUserBinaryMessage(activeAgentUid, buf);
                        }
                    });
                    return;
                }
                if (event.kind === 'subtitle') {
                    const ctx = resolveBoundSessionContext(config.sessionId);
                    for (const item of event.items) {
                        const role = item.userId === start.agentUid ? 'bot' : 'user';
                        if (role === 'user') {
                            recordVoiceDebug(
                                `subv user def=${item.definite} para=${item.paragraph} r=${item.roundId ?? '-'} (${item.text.length}c)`,
                            );
                        }
                        recordVoiceSubtitle(item, role, ctx);
                    }
                    return;
                }
                // event.kind === 'mode'
                if (storage.getState().realtimeMode !== event.mode) {
                    recordVoiceDebug(`mode → ${event.mode}`);
                }
                if (event.mode === 'thinking' || event.mode === 'speaking') {
                    finalizePendingUserSubtitles();
                }
                if (event.mode === 'thinking') {
                    setRealtimeModeIfCurrent(version, 'thinking', true);
                    clearThinkingTimeout();
                    thinkingTimeoutId = setTimeout(() => {
                        thinkingTimeoutId = null;
                        if (storage.getState().realtimeMode === 'thinking') {
                            setRealtimeModeIfCurrent(version, 'idle', true);
                        }
                    }, THINKING_TIMEOUT_MS);
                } else if (event.mode === 'speaking') {
                    clearThinkingTimeout();
                    setRealtimeModeIfCurrent(version, 'speaking', true);
                } else {
                    clearThinkingTimeout();
                    setRealtimeModeIfCurrent(version, 'idle', true);
                }
            });

            nextEngine.on(VERTC.events.onLocalAudioPropertiesReport, (infos) => {
                if (version !== getSessionVersion()) return;
                const state = storage.getState();
                if (state.microphoneMuted || state.realtimeStatus !== 'connected') {
                    resetUserSpeaking();
                    return;
                }
                const speaking = Array.isArray(infos) && infos.some((entry) => {
                    const vol = entry?.audioPropertiesInfo?.linearVolume ?? 0;
                    return vol >= 26;
                });
                reportLocalAudioActivity(speaking);
            });

            try {
                nextEngine.enableAudioPropertiesReport({ interval: 180 });
            } catch (error) {
                console.warn('[HappyVoice] enableAudioPropertiesReport failed:', error);
            }

            nextEngine.on(VERTC.events.onAutoplayFailed, () => {
                const resume = () => {
                    try {
                        (nextEngine as unknown as { play?: () => void }).play?.();
                    } catch {}
                    window.removeEventListener('pointerdown', resume);
                };
                window.addEventListener('pointerdown', resume, { once: true });
            });

            await nextEngine.joinRoom(
                start.rtcToken,
                start.roomId,
                { userId: start.uid },
                { isAutoPublish: true, isAutoSubscribeAudio: true, roomProfileType: RoomProfileType.chat },
            );

            if (version !== getSessionVersion()) {
                await teardownLocalEngine(nextEngine);
                stopGatewaySessionBestEffort(startedGatewaySessionId);
                return;
            }

            await nextEngine.startAudioCapture();

            if (version !== getSessionVersion()) {
                await teardownLocalEngine(nextEngine);
                stopGatewaySessionBestEffort(startedGatewaySessionId);
                return;
            }

            engine = nextEngine;
            activeGatewaySessionId = startedGatewaySessionId;
            activeAgentUid = start.agentUid;
            activeVersion = version;

            if (storage.getState().microphoneMuted) {
                await nextEngine.unpublishStream(MediaType.AUDIO).catch(() => {});
            }

            recordVoiceDebug('RTC joined · listening');
            setRealtimeStatusIfCurrent(version, 'connected');
            setRealtimeModeIfCurrent(version, 'idle', true);
        } catch (error) {
            console.error('[HappyVoice] Failed to start session:', error);
            if (version === getSessionVersion()) {
                recordVoiceDebug(
                    `Start failed: ${error instanceof Error ? error.message : String(error)}`,
                    true,
                );
                const gatewayToStop = activeGatewaySessionId ?? startedGatewaySessionId;
                activeGatewaySessionId = null;
                activeAgentUid = null;
                resetHappyVoiceRelay();
                if (engine === nextEngine) {
                    await teardownEngine();
                } else {
                    await teardownLocalEngine(nextEngine);
                }
                stopGatewaySessionBestEffort(gatewayToStop);
                markRealtimeSessionFailed(version);
            } else {
                await teardownLocalEngine(nextEngine);
                stopGatewaySessionBestEffort(startedGatewaySessionId);
            }
        }
    }

    async endSession(): Promise<void> {
        const gatewaySessionId = activeGatewaySessionId;
        activeGatewaySessionId = null;
        activeAgentUid = null;
        resetHappyVoiceRelay();
        finalizePendingUserSubtitles();
        recordVoiceDebug('Voice session ended');

        await teardownEngine();
        stopGatewaySessionBestEffort(gatewaySessionId);

        storage.getState().setRealtimeStatus('disconnected');
        storage.getState().setRealtimeMode('idle', true);
        storage.getState().clearRealtimeModeDebounce();
    }

    async setMicrophoneMuted(muted: boolean): Promise<void> {
        if (muted) {
            resetUserSpeaking();
        }
        if (!engine) return;
        try {
            if (muted) {
                await engine.unpublishStream(MediaType.AUDIO);
            } else {
                await engine.publishStream(MediaType.AUDIO);
            }
            recordVoiceDebug(muted ? 'Microphone muted' : 'Microphone unmuted');
        } catch (error) {
            console.error('[HappyVoice] Failed to set mic muted state:', error);
        }
    }

    sendTextMessage(message: string): void {
        handleHappyVoiceNotify(message, activeVersion, sendAgentCommand);
    }

    sendContextualUpdate(_update: string): void {
        // Replies are read directly from storage by happyVoiceRelay on ready/message arrival.
    }
}

export const HappyVoiceSession: React.FC = () => {
    const hasRegistered = useRef(false);

    useEffect(() => {
        if (!hasRegistered.current) {
            registerVoiceSession(new HappyVoiceSessionImpl());
            hasRegistered.current = true;
        }
    }, []);

    return null;
};
