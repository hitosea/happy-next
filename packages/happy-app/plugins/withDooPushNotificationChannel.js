const { AndroidConfig, withAndroidManifest } = require('expo/config-plugins');

const FIREBASE_DEFAULT_NOTIFICATION_CHANNEL =
    'com.google.firebase.messaging.default_notification_channel_id';
const DOOPUSH_DEFAULT_NOTIFICATION_CHANNEL = 'doopush_default_channel';
const DOOPUSH_FCM_CLICK_ACTION = 'FLUTTER_NOTIFICATION_CLICK';
const ANDROID_DEFAULT_CATEGORY = 'android.intent.category.DEFAULT';

function ensureDooPushDefaultNotificationChannel(manifest) {
    const application = AndroidConfig.Manifest.getMainApplication(manifest);
    if (!application) {
        return false;
    }

    const metadata = application['meta-data'] ?? [];
    let defaultChannel = metadata.find(
        (entry) => entry.$?.['android:name'] === FIREBASE_DEFAULT_NOTIFICATION_CHANNEL,
    );

    if (!defaultChannel) {
        defaultChannel = {
            $: {
                'android:name': FIREBASE_DEFAULT_NOTIFICATION_CHANNEL,
                'android:value': DOOPUSH_DEFAULT_NOTIFICATION_CHANNEL,
            },
        };
        metadata.push(defaultChannel);
        application['meta-data'] = metadata;
    } else {
        defaultChannel.$['android:value'] = DOOPUSH_DEFAULT_NOTIFICATION_CHANNEL;
    }

    AndroidConfig.Manifest.ensureToolsAvailable(manifest);
    defaultChannel.$['tools:replace'] = 'android:value';
    return true;
}

/**
 * DooPush's FCM v1 sender sets `android.notification.click_action = "FLUTTER_NOTIFICATION_CLICK"`.
 * Expo's built-in `android.intentFilters` always prefixes `android.intent.action.`, so register
 * the exact unprefixed action directly on MainActivity so background/killed FCM notification taps
 * resolve MainActivity and deliver the FCM data extras to expo-notifications.
 */
function ensureDooPushClickIntentFilter(manifest) {
    const mainActivity = AndroidConfig.Manifest.getMainActivity(manifest);
    if (!mainActivity) {
        return false;
    }

    const intentFilters = mainActivity['intent-filter'] ?? [];
    const alreadyPresent = intentFilters.some((filter) =>
        Array.isArray(filter.action)
        && filter.action.some((action) => action.$?.['android:name'] === DOOPUSH_FCM_CLICK_ACTION),
    );

    if (!alreadyPresent) {
        intentFilters.push({
            action: [
                {
                    $: {
                        'android:name': DOOPUSH_FCM_CLICK_ACTION,
                    },
                },
            ],
            category: [
                {
                    $: {
                        'android:name': ANDROID_DEFAULT_CATEGORY,
                    },
                },
            ],
        });
        mainActivity['intent-filter'] = intentFilters;
    }

    return true;
}

/**
 * Configures Android manifest entries required for DooPush notifications:
 * 1. Keeps the host application's Firebase default notification channel authoritative.
 * 2. Registers the `FLUTTER_NOTIFICATION_CLICK` intent filter on MainActivity so tapping
 *    system-displayed FCM notifications launches the app with the notification's payload extras.
 */
function withDooPushNotificationChannel(config, options = {}) {
    return withAndroidManifest(config, (cfg) => {
        if (options.enabled !== true) {
            return cfg;
        }
        ensureDooPushDefaultNotificationChannel(cfg.modResults);
        ensureDooPushClickIntentFilter(cfg.modResults);
        return cfg;
    });
}

module.exports = withDooPushNotificationChannel;
module.exports.ensureDooPushDefaultNotificationChannel = ensureDooPushDefaultNotificationChannel;
module.exports.ensureDooPushClickIntentFilter = ensureDooPushClickIntentFilter;
module.exports.DOOPUSH_DEFAULT_NOTIFICATION_CHANNEL = DOOPUSH_DEFAULT_NOTIFICATION_CHANNEL;
module.exports.DOOPUSH_FCM_CLICK_ACTION = DOOPUSH_FCM_CLICK_ACTION;
