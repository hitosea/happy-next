const { withAndroidManifest } = require('@expo/config-plugins');

/**
 * Adds `<profileable android:shell="true" />` to `<application>` so Release builds can be
 * profiled with Perfetto, simpleperf, and Android Studio Profiler without enabling
 * `android:debuggable="true"` (which slows down ART/Hermes).
 */
module.exports = function withAndroidProfileable(config) {
    return withAndroidManifest(config, (config) => {
        const application = config.modResults.manifest.application?.[0];
        if (!application) {
            return config;
        }
        const profileable = application.profileable ?? [];
        const hasShellProfileable = profileable.some(
            (entry) => entry?.$?.['android:shell'] === 'true',
        );
        if (!hasShellProfileable) {
            profileable.push({
                $: {
                    'android:shell': 'true',
                },
            });
            application.profileable = profileable;
        }
        return config;
    });
};
