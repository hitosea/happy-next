import {
    CROSS_MACHINE_POLICY_KV_KEY,
    type CrossMachinePolicy,
} from 'happy-wire';
import { getServerUrl } from './serverConfig';
import { encodeBase64 } from '@/encryption/base64';

let mirrorQueue: Promise<void> = Promise.resolve();

/**
 * Mirrors the account's cross-machine authorization policy into `/v1/kv/cross_machine_policy`
 * so `happy-cli` can evaluate firewall rules without decrypting account settings.
 * Serialized to prevent concurrent version conflicts, with a single retry on 409.
 */
export function mirrorCrossMachinePolicyToKv(
    policy: CrossMachinePolicy,
    token: string | null | undefined,
): Promise<void> {
    if (!token) {
        return Promise.resolve();
    }

    const run = async () => {
        const serverUrl = getServerUrl();
        const headers = {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
        };

        const json = JSON.stringify({
            ...policy,
            updatedAt: Date.now(),
        });
        const encoded = encodeBase64(new TextEncoder().encode(json));

        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                let version = -1;
                const getRes = await fetch(
                    `${serverUrl}/v1/kv/${encodeURIComponent(CROSS_MACHINE_POLICY_KV_KEY)}`,
                    { headers },
                );
                if (getRes.ok) {
                    const existing = await getRes.json();
                    if (typeof existing?.version === 'number') {
                        version = existing.version;
                    }
                }
                const postRes = await fetch(`${serverUrl}/v1/kv`, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({
                        mutations: [
                            {
                                key: CROSS_MACHINE_POLICY_KV_KEY,
                                value: encoded,
                                version,
                            },
                        ],
                    }),
                });
                if (postRes.ok) {
                    return;
                }
                if (postRes.status !== 409) {
                    return;
                }
            } catch {
                // Best-effort KV mirror; account settings already persist the source of truth
                return;
            }
        }
    };

    const next = mirrorQueue.then(run, run);
    mirrorQueue = next.catch(() => {});
    return next;
}

/**
 * Waits for any in-flight policy KV mirror triggered by `sync.applySettings(...)`
 * to finish without issuing a duplicate write.
 */
export function waitForCrossMachinePolicyMirror(): Promise<void> {
    return mirrorQueue;
}
