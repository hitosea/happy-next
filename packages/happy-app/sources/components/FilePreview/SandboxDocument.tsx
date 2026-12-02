import * as React from 'react';
import { Platform, View } from 'react-native';
import { DARK_DOCUMENT_BACKGROUND } from './staticDocument';

function parseMermaidExpandIndex(data: unknown): number | null {
    if (!data || typeof data !== 'object') return null;
    const record = data as { type?: unknown; index?: unknown };
    if (record.type !== 'preview-mermaid-expand') return null;
    if (typeof record.index !== 'number' || !Number.isInteger(record.index) || record.index < 0) {
        return null;
    }
    return record.index;
}

/**
 * The frame paints the document's own reading background, so the gap before the document loads is
 * the color the document will be rather than white.
 */
export function SandboxDocument({
    html,
    scripts = false,
    dark = false,
    title,
    onError,
    onMermaidExpand,
}: {
    html: string;
    scripts?: boolean;
    dark?: boolean;
    title: string;
    onError: () => void;
    onMermaidExpand?: (index: number) => void;
}) {
    const frame = React.useRef<HTMLIFrameElement>(null);
    const native = React.useRef<{ injectJavaScript: (script: string) => void }>(null);
    const source = React.useMemo(() => ({ html }), [html]);
    const updateTheme = React.useCallback(() => {
        if (!scripts) return;
        if (Platform.OS === 'web') {
            // The opaque-origin reader receives only a fixed display preference.
            frame.current?.contentWindow?.postMessage({ type: 'preview-theme', dark }, '*');
        } else {
            native.current?.injectJavaScript(`document.documentElement.classList.toggle('preview-dark', ${dark});true;`);
        }
    }, [scripts, dark]);
    React.useEffect(updateTheme, [updateTheme]);
    React.useEffect(() => {
        if (Platform.OS !== 'web' || !scripts || !onMermaidExpand || typeof window === 'undefined') {
            return;
        }
        const handleMessage = (event: MessageEvent) => {
            if (!frame.current?.contentWindow || event.source !== frame.current.contentWindow) {
                return;
            }
            const index = parseMermaidExpandIndex(event.data);
            if (index !== null) {
                onMermaidExpand(index);
            }
        };
        window.addEventListener('message', handleMessage);
        return () => window.removeEventListener('message', handleMessage);
    }, [scripts, onMermaidExpand]);
    const handleNativeMessage = React.useCallback(
        (event: { nativeEvent?: { data?: string } }) => {
            if (!scripts || !onMermaidExpand) return;
            const raw = event.nativeEvent?.data;
            if (!raw) return;
            try {
                const index = parseMermaidExpandIndex(JSON.parse(raw));
                if (index !== null) {
                    onMermaidExpand(index);
                }
            } catch {
                // Ignore non-JSON or unrelated messages.
            }
        },
        [scripts, onMermaidExpand]
    );
    if (Platform.OS === 'web') {
        return React.createElement('iframe', {
            key: scripts ? 'scripts' : 'static',
            ref: frame,
            onLoad: updateTheme,
            title,
            srcDoc: html,
            sandbox: scripts ? 'allow-scripts' : '',
            referrerPolicy: 'no-referrer',
            style: {
                width: '100%',
                height: '100%',
                border: 0,
                backgroundColor: dark ? DARK_DOCUMENT_BACKGROUND : '#fff',
                display: 'block',
            },
            onError,
        });
    }
    const WebView = require('react-native-webview').default;
    return (
        <View style={{ flex: 1 }}>
            <WebView
                key={scripts ? 'scripts' : 'static'}
                ref={native}
                source={source}
                onLoadEnd={updateTheme}
                onMessage={scripts && onMermaidExpand ? handleNativeMessage : undefined}
                originWhitelist={['*']}
                onShouldStartLoadWithRequest={(request: { url: string }) =>
                    request.url === 'about:blank' ||
                    request.url === 'about:srcdoc'
                }
                javaScriptEnabled={scripts}
                javaScriptCanOpenWindowsAutomatically={false}
                allowFileAccess={false}
                allowFileAccessFromFileURLs={false}
                allowUniversalAccessFromFileURLs={false}
                sharedCookiesEnabled={false}
                thirdPartyCookiesEnabled={false}
                domStorageEnabled={false}
                mixedContentMode="never"
                setSupportMultipleWindows
                onOpenWindow={() => {}}
                onError={onError}
                onContentProcessDidTerminate={onError}
                onRenderProcessGone={onError}
                // Unset, the new architecture passes 0 on iOS and a flick stops the moment the finger lifts;
                // only iOS turns "normal" into a number, Android casts the string and crashes
                decelerationRate={Platform.OS === 'ios' ? 'normal' : undefined}
                style={{ flex: 1, backgroundColor: dark ? DARK_DOCUMENT_BACKGROUND : '#fff' }}
            />
        </View>
    );
}
