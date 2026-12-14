import React, { useEffect, useRef } from 'react';
import {
    RTCManager, ChannelProfile, MessageConfig, AudioRoute,
    AudioPropertiesMode, AudioReportMode,
    type IEngine, type IRoom, type ErrorCode, type LocalAudioPropertiesInfo,
} from '@volcengine/react-native-rtc';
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

let manager: RTCManager | null = null;
let engine: IEngine | null = null;
let room: IRoom | null = null;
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

function teardownLocalInstance(localRoom: IRoom | null, localEngine: IEngine | null, localManager: RTCManager | null) {
    try {
        localRoom?.leaveRoom();
    } catch (error) {
        console.warn('[HappyVoice] leaveRoom failed:', error);
    }
    try {
        localEngine?.stopAudioCapture();
    } catch { /* ignore */ }
    try {
        localManager?.destroyRTCEngine();
    } catch (error) {
        console.warn('[HappyVoice] destroyRTCEngine failed:', error);
    }
}

async function teardownEngine() {
    clearThinkingTimeout();
    resetUserSpeaking();
    // RN SDK room/engine calls return synchronous status codes (not Promises,
    // unlike the web @volcengine/rtc SDK), so there is nothing to await here.
    teardownLocalInstance(room, engine, manager);
    room = null;
    engine = null;
    manager = null;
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

/** Send a control command to the agent over the 'ctrl' channel. */
function sendAgentCommand(command: string, message: string) {
    if (!room || !activeAgentUid) return;
    try {
        room.sendUserBinaryMessage(activeAgentUid, buildAgentCommand(command, message), MessageConfig.RELIABLE_ORDERED);
    } catch (error) {
        console.warn('[HappyVoice] sendAgentCommand failed:', error);
    }
}

function applyMode(version: number, mode: 'thinking' | 'speaking' | 'idle') {
    const prevMode = storage.getState().realtimeMode;
    if (prevMode !== mode) {
        recordVoiceDebug(`mode → ${mode}`);
    }
    if (mode === 'thinking' || mode === 'speaking') {
        finalizePendingUserSubtitles();
    }
    if (mode === 'thinking') {
        setRealtimeModeIfCurrent(version, 'thinking', true);
        clearThinkingTimeout();
        thinkingTimeoutId = setTimeout(() => {
            thinkingTimeoutId = null;
            if (storage.getState().realtimeMode === 'thinking') {
                setRealtimeModeIfCurrent(version, 'idle', true);
            }
        }, THINKING_TIMEOUT_MS);
    } else if (mode === 'speaking') {
        clearThinkingTimeout();
        setRealtimeModeIfCurrent(version, 'speaking', true);
    } else {
        clearThinkingTimeout();
        setRealtimeModeIfCurrent(version, 'idle', true);
    }
}

class HappyVoiceSessionImpl implements VoiceSession {
    async startSession(config: VoiceSessionConfig): Promise<void> {
        const version = getSessionVersion();
        let startedGatewaySessionId: string | null = null;
        let nextManager: RTCManager | null = null;
        let nextEngine: IEngine | null = null;
        let nextRoom: IRoom | null = null;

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

            nextManager = new RTCManager();
            nextEngine = await nextManager.createRTCEngine({ appID: start.appId });

            if (version !== getSessionVersion()) {
                teardownLocalInstance(null, nextEngine, nextManager);
                stopGatewaySessionBestEffort(startedGatewaySessionId);
                return;
            }

            // Engine-level events (errors + local mic VAD/volume for zero-latency speaking glow).
            nextEngine.setRtcVideoEventHandler({
                onError: (code: ErrorCode) => console.error('[HappyVoice] RTC error:', code),
                onLocalAudioPropertiesReport: (infos: LocalAudioPropertiesInfo[]) => {
                    if (version !== getSessionVersion()) return;
                    const state = storage.getState();
                    if (state.microphoneMuted || state.realtimeStatus !== 'connected') {
                        resetUserSpeaking();
                        return;
                    }
                    const speaking = Array.isArray(infos) && infos.some((entry) => {
                        const info = entry?.audioPropertiesInfo;
                        if (!info) return false;
                        const vol = typeof info.linearVolume === 'number' ? info.linearVolume : 0;
                        if (typeof info.vad === 'number' && info.vad >= 0) {
                            return info.vad === 1 && vol >= 16;
                        }
                        return vol >= 26;
                    });
                    reportLocalAudioActivity(speaking);
                },
            });

            try {
                nextEngine.enableAudioPropertiesReport({
                    interval: 180,
                    enableSpectrum: false,
                    enableVad: true,
                    localMainReportMode: AudioReportMode.AUDIO_REPORT_MODE_RESET,
                    audioReportMode: AudioPropertiesMode.AUDIO_PROPERTIES_MODE_MICROPHONE,
                    smooth: 0.3,
                    enableVoicePitch: false,
                });
            } catch (error) {
                console.warn('[HappyVoice] enableAudioPropertiesReport failed:', error);
            }

            // The chat/communication profile defaults audio output to the earpiece
            // (like a phone call), so the agent's voice is inaudible held normally.
            // Route to the loudspeaker for a hands-free voice assistant.
            nextEngine.setDefaultAudioRoute(AudioRoute.AUDIO_ROUTE_SPEAKERPHONE);

            nextRoom = nextEngine.createRTCRoom(start.roomId);
            // The AIGC agent broadcasts conv/tool/func/subv binary messages on the room channel.
            const onBinary = (_uid: string, message: ArrayBuffer) => {
                if (version !== getSessionVersion()) return;
                const event = parseAgentMessage(message);
                if (!event) return;
                if (event.kind === 'tool') {
                    runFunctionCall(event.payload, (buf) => {
                        if (version === getSessionVersion() && room && activeAgentUid) {
                            room.sendUserBinaryMessage(activeAgentUid, buf, MessageConfig.RELIABLE_ORDERED);
                        }
                    }).catch((e) => console.error('[HappyVoice] runFunctionCall failed:', e));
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
                applyMode(version, event.mode);
            };

            // Assign module handles before joinRoom so synchronous/early callbacks see active ids.
            manager = nextManager;
            engine = nextEngine;
            room = nextRoom;
            activeGatewaySessionId = startedGatewaySessionId;
            activeAgentUid = start.agentUid;
            activeVersion = version;

            // joinRoom/startAudioCapture return synchronous status codes; the real
            // room-join result arrives asynchronously via onRoomStateChanged
            // (state 0 = joined, non-zero = failure or subsequent fatal room error).
            let joined = false;
            nextRoom.setRTCRoomEventHandler({
                onRoomBinaryMessageReceived: onBinary,
                onRoomStateChanged: (_roomId: string, _uid: string, state: number) => {
                    if (version !== getSessionVersion()) return;
                    if (!joined) {
                        joined = true;
                        if (state === 0) {
                            recordVoiceDebug('RTC joined · listening');
                            setRealtimeStatusIfCurrent(version, 'connected');
                            setRealtimeModeIfCurrent(version, 'idle', true);
                            if (storage.getState().microphoneMuted) {
                                try {
                                    nextRoom?.publishStreamAudio(false);
                                } catch { /* ignore */ }
                            }
                        } else {
                            handleUnexpectedDisconnect(version, `join failed, state=${state}`);
                        }
                        return;
                    }
                    // Post-join non-zero room state indicates fatal disconnect / kick / token expiry.
                    if (state !== 0) {
                        handleUnexpectedDisconnect(version, `room state error, state=${state}`);
                    }
                },
                onUserLeave: (uid: string, reason: number) => {
                    if (version !== getSessionVersion()) return;
                    if (uid === start.agentUid) {
                        handleUnexpectedDisconnect(version, `agent left room (reason=${reason})`);
                    }
                },
            });

            nextRoom.joinRoom({
                token: start.rtcToken,
                userId: start.uid,
                roomConfigs: {
                    profile: ChannelProfile.CHANNEL_PROFILE_CHAT,
                    isAutoPublishAudio: true,
                    isAutoPublishVideo: false,
                    isAutoSubscribeAudio: true,
                    isAutoSubscribeVideo: false,
                },
            });
            nextEngine.startAudioCapture();
            // Status is set to 'connected' by onRoomStateChanged above.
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
                if (room === nextRoom || engine === nextEngine || manager === nextManager) {
                    await teardownEngine();
                } else {
                    teardownLocalInstance(nextRoom, nextEngine, nextManager);
                }
                stopGatewaySessionBestEffort(gatewayToStop);
                markRealtimeSessionFailed(version);
            } else {
                teardownLocalInstance(nextRoom, nextEngine, nextManager);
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
        if (!room) return;
        try {
            room.publishStreamAudio(!muted);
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
