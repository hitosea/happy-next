import * as React from 'react';
import { ActivityIndicator, Platform, View } from 'react-native';
import { createVideoHtmlFile } from './sharedVideoHtml';

function WebVideoPlayer({
    uri,
    attempt,
    onError,
    onTap,
    onPlaybackState,
}: {
    uri: string;
    attempt: number;
    onError: () => void;
    onTap: () => void;
    onPlaybackState: (playing: boolean) => void;
}) {
    return React.createElement('video', {
        key: attempt,
        src: uri,
        controls: true,
        autoPlay: true,
        playsInline: true,
        preload: 'metadata',
        onError,
        onClick: onTap,
        onPlay: () => onPlaybackState(true),
        onPause: () => onPlaybackState(false),
        onEnded: () => onPlaybackState(false),
        style: {
            width: '100%',
            height: '100%',
            display: 'block',
            backgroundColor: '#000',
            objectFit: 'contain',
        },
    });
}

function NativeVideoPlayer({
    uri,
    attempt,
    onError,
    onTap,
    onPlaybackState,
}: {
    uri: string;
    attempt: number;
    onError: () => void;
    onTap: () => void;
    onPlaybackState: (playing: boolean) => void;
}) {
    const [player, setPlayer] = React.useState<{
        htmlUri: string;
        directoryUri: string;
        cleanup: () => void;
    } | null>(null);

    React.useEffect(() => {
        let cancelled = false;
        let cleanup: (() => void) | null = null;
        setPlayer(null);
        try {
            const created = createVideoHtmlFile(uri);
            cleanup = created.cleanup;
            if (!cancelled) setPlayer(created);
        } catch {
            if (!cancelled) onError();
        }
        return () => {
            cancelled = true;
            cleanup?.();
        };
    }, [uri, attempt, onError]);

    const handleMessage = React.useCallback(
        (event: { nativeEvent?: { data?: string } }) => {
            try {
                const data = JSON.parse(event.nativeEvent?.data || '');
                if (data?.type === 'error') onError();
                if (data?.type === 'tap') onTap();
                if (data?.type === 'state') onPlaybackState(Boolean(data.playing));
            } catch {
                // Ignore unrelated messages from the page.
            }
        },
        [onError, onTap, onPlaybackState],
    );
    const allowNavigation = React.useCallback((request: { url: string }) => (
        request.url === 'about:blank' || request.url.startsWith('file://')
    ), []);

    if (!player) {
        return (
            <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#000' }}>
                <ActivityIndicator color="#fff" />
            </View>
        );
    }
    const WebView = require('react-native-webview').default;
    return (
        <WebView
            key={`${player.htmlUri}:${attempt}`}
            source={{ uri: player.htmlUri }}
            allowingReadAccessToURL={player.directoryUri}
            originWhitelist={['*']}
            allowFileAccess
            allowFileAccessFromFileURLs
            allowUniversalAccessFromFileURLs={false}
            javaScriptEnabled
            domStorageEnabled={false}
            sharedCookiesEnabled={false}
            thirdPartyCookiesEnabled={false}
            mixedContentMode="never"
            allowsInlineMediaPlayback
            allowsPictureInPictureMediaPlayback
            allowsAirPlayForMediaPlayback
            allowsFullscreenVideo
            allowsLinkPreview={false}
            mediaPlaybackRequiresUserAction={false}
            setSupportMultipleWindows={false}
            scrollEnabled={false}
            bounces={false}
            androidLayerType="hardware"
            onShouldStartLoadWithRequest={allowNavigation}
            onMessage={handleMessage}
            onError={onError}
            onContentProcessDidTerminate={onError}
            onRenderProcessGone={onError}
            // Unset, the new architecture passes 0 on iOS and a flick stops the moment the finger lifts;
            // only iOS turns "normal" into a number, Android casts the string and crashes
            decelerationRate={Platform.OS === 'ios' ? 'normal' : undefined}
            style={{ flex: 1, backgroundColor: '#000' }}
        />
    );
}

/** The video surface: an HTML5 player on web, a sandboxed WebView around a local page on native. */
export function MediaVideoPlayer(props: {
    uri: string;
    attempt: number;
    onError: () => void;
    onTap: () => void;
    onPlaybackState: (playing: boolean) => void;
}) {
    return Platform.OS === 'web' ? (
        <WebVideoPlayer {...props} />
    ) : (
        <NativeVideoPlayer {...props} />
    );
}
