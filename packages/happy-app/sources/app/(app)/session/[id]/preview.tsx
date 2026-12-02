import * as React from 'react';
import { Platform, View } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { consumePreviewHtml } from '@/components/tools/previewHtmlStore';
import { StyleSheet } from 'react-native-unistyles';
import { useSoftHeaderInset } from '@/components/navigation/softHeader';

export default React.memo(() => {
    const router = useRouter();
    const { html, title } = React.useMemo(() => consumePreviewHtml(), []);
    // The header is only made transparent so it matches its neighbours through the push
    // transition; the page itself starts below it, as an arbitrary web page has no business
    // scrolling under the header.
    const softHeaderInset = useSoftHeaderInset();

    if (!html) {
        router.back();
        return null;
    }

    return (
        <View style={[styles.container, { paddingTop: softHeaderInset }]}>
            {/* The title the agent gave the page; without one the layout's generic title stays. */}
            {title?.trim() ? <Stack.Screen options={{ headerTitle: title.trim() }} /> : null}
            {Platform.OS === 'web' ? (
                // react-native-webview has no web implementation. The agent's page runs its scripts
                // inside an opaque-origin sandbox, so it can't reach the app's storage or session.
                React.createElement('iframe', {
                    title: title?.trim() || 'Preview',
                    srcDoc: html,
                    sandbox: 'allow-scripts',
                    referrerPolicy: 'no-referrer',
                    style: { flex: 1, width: '100%', height: '100%', border: 0, display: 'block', backgroundColor: '#fff' },
                })
            ) : (
                <NativeWebView html={html} />
            )}
        </View>
    );
});

function NativeWebView({ html }: { html: string }) {
    const WebView = require('react-native-webview').default;
    return (
        <WebView
            source={{ html }}
            style={styles.webview}
            originWhitelist={['*']}
            javaScriptEnabled={true}
            scrollEnabled={true}
            // Keeps the page's end clear of the home indicator; the web view defaults to "never".
            contentInsetAdjustmentBehavior="automatic"
            // Unset, the new architecture passes 0 on iOS and a flick stops the moment the finger lifts;
            // only iOS turns "normal" into a number, Android casts the string and crashes
            decelerationRate={Platform.OS === 'ios' ? 'normal' : undefined}
        />
    );
}

const styles = StyleSheet.create((_theme) => ({
    container: {
        flex: 1,
    },
    webview: {
        flex: 1,
    },
}));
