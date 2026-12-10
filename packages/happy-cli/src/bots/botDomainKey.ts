import axios from 'axios';
import {
    BOT_DOMAIN_KEY_INFO,
    BOT_DOMAIN_KEY_PURPOSE,
    BOT_SEAL_PREFIX,
} from 'happy-wire';
import {
    decodeBase64,
    decrypt,
    decryptWithDataKey,
    encodeBase64,
    encryptWithDataKey,
} from '@/api/encryption';
import { configuration } from '@/configuration';
import { readSettings, type Credentials } from '@/persistence';
import { deriveKey } from '@/utils/deriveKey';

/**
 * In-memory cache of the account's `botDomainKey` keyed by auth token.
 * Security invariant: `botDomainKey` MUST NEVER be exported to child process
 * environment variables or written in plaintext to disk.
 */
const botDomainKeyCache = new Map<string, Promise<Uint8Array>>();

function isSealedBotEnvelope(value: unknown): value is string {
    return typeof value === 'string' && value.startsWith(BOT_SEAL_PREFIX);
}

/**
 * Seals arbitrary JSON-serializable data with the 32-byte `botDomainKey`
 * using Happy's `e2e1:` AES-256-GCM envelope format.
 */
export function sealForBotDomain(value: unknown, botDomainKey: Uint8Array): string {
    return BOT_SEAL_PREFIX + encodeBase64(encryptWithDataKey(value, botDomainKey));
}

/**
 * Opens an `e2e1:` envelope sealed with `botDomainKey`.
 * Returns `null` if the value is unsealed, corrupted, or sealed with another key.
 */
export function openFromBotDomain<T>(sealed: unknown, botDomainKey: Uint8Array): T | null {
    if (!isSealedBotEnvelope(sealed)) {
        return null;
    }
    try {
        return decryptWithDataKey(
            decodeBase64(sealed.slice(BOT_SEAL_PREFIX.length)),
            botDomainKey,
        ) as T | null;
    } catch {
        return null;
    }
}

/**
 * Wraps a 32-byte per-session `sessionKey` into `Session.botDataKey` (`e2e1:`)
 * so account-level Bots holding `botDomainKey` can read/manage non-private sessions.
 */
export function sealSessionKeyForBots(sessionKey: Uint8Array, botDomainKey: Uint8Array): string {
    if (sessionKey.length !== 32) {
        throw new Error(`Expected 32-byte sessionKey, got ${sessionKey.length} bytes`);
    }
    return sealForBotDomain({ v: 1, key: encodeBase64(sessionKey) }, botDomainKey);
}

/**
 * Unwraps a 32-byte per-session `sessionKey` from `Session.botDataKey`.
 * Returns `null` for private sessions (`botDataKey == null`) or undecryptable values.
 */
export function openSessionKeyForBots(
    botDataKey: unknown,
    botDomainKey: Uint8Array,
): Uint8Array | null {
    const opened = openFromBotDomain<{ key?: string }>(botDataKey, botDomainKey);
    if (!opened || typeof opened.key !== 'string') {
        return null;
    }
    try {
        const bytes = decodeBase64(opened.key);
        return bytes.length === 32 ? bytes : null;
    } catch {
        return null;
    }
}

/**
 * Loads the account's 32-byte `botDomainKey` into process memory.
 * - Legacy credentials derive it directly from `masterSecret` (`Happy Bot` / `domain`).
 * - DataKey credentials read `Machine.botDomainKey` from `/v1/machines/:machineId`
 *   and open it with this machine's `machineKey`.
 */
export function loadBotDomainKey(credential: Credentials): Promise<Uint8Array> {
    const cacheKey = credential.token;
    const cached = botDomainKeyCache.get(cacheKey);
    if (cached) {
        return cached;
    }

    const loading = (async () => {
        if (credential.encryption.type === 'legacy') {
            return deriveKey(
                credential.encryption.secret,
                BOT_DOMAIN_KEY_INFO,
                [BOT_DOMAIN_KEY_PURPOSE],
            );
        }

        const { machineId } = await readSettings();
        if (!machineId) {
            throw new Error('Machine ID not initialized; cannot load botDomainKey');
        }
        const response = await axios.get(
            `${configuration.serverUrl}/v1/machines/${encodeURIComponent(machineId)}`,
            {
                headers: { Authorization: `Bearer ${credential.token}` },
                timeout: 30_000,
            },
        );
        const sealed: string | null | undefined = response.data?.machine?.botDomainKey;
        const opened = sealed
            ? (decrypt(credential.encryption.machineKey, 'dataKey', decodeBase64(sealed)) as {
                key?: string;
            } | null)
            : null;
        const key = typeof opened?.key === 'string' ? decodeBase64(opened.key) : null;
        if (!key || key.length !== 32) {
            throw new Error(
                'This machine has not received the botDomainKey yet: enable Bots for this machine in the Happy app and try again',
            );
        }
        return key;
    })();

    botDomainKeyCache.set(cacheKey, loading);
    // Do not cache rejections: the user may authorize this machine in the app at any time.
    loading.catch(() => botDomainKeyCache.delete(cacheKey));
    return loading;
}

/**
 * Best-effort loader used during normal session creation so machines without
 * `botDomainKey` still create sessions smoothly (just without `botDataKey`).
 */
export async function tryLoadBotDomainKey(credential: Credentials): Promise<Uint8Array | null> {
    try {
        return await loadBotDomainKey(credential);
    } catch {
        return null;
    }
}

export function clearBotDomainKeyCache(): void {
    botDomainKeyCache.clear();
}
