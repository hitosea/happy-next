import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
    assertCleanProductionBundle,
    buildExportArgs,
    collectDisallowedLocalDevUrls,
    composeBuildEnv,
} from './ota';

const tempDirs: string[] = [];

function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'happy-ota-test-'));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

describe('ota publish env & bundle guards', () => {
    it('strips host EXPO_PUBLIC_* vars and disables dotenv autoloading', () => {
        const result = composeBuildEnv(
            {
                PATH: '/usr/bin',
                EXPO_PUBLIC_HAPPY_SERVER_URL: 'https://3031--dev.example.com',
                EXPO_PUBLIC_VOICE_BASE_URL: 'https://3040--dev.example.com',
            },
            {
                EXPO_PUBLIC_VOICE_BASE_URL: 'https://voice.happy-next.com',
                EXPO_PUBLIC_DOOPUSH_APP_ID: '5',
            },
            'production',
        );

        expect(result.PATH).toBe('/usr/bin');
        expect(result.EXPO_PUBLIC_HAPPY_SERVER_URL).toBeUndefined();
        expect(result.EXPO_PUBLIC_VOICE_BASE_URL).toBe('https://voice.happy-next.com');
        expect(result.EXPO_PUBLIC_DOOPUSH_APP_ID).toBe('5');
        expect(result.APP_ENV).toBe('production');
        expect(result.NODE_ENV).toBe('production');
        expect(result.CI).toBe('1');
        expect(result.EXPO_NO_DOTENV).toBe('1');
    });

    it('collects local dev URLs that differ from the target build env', () => {
        const dir = makeTempDir();
        fs.writeFileSync(
            path.join(dir, '.env'),
            [
                'EXPO_PUBLIC_HAPPY_SERVER_URL=https://3031--dev.example.com',
                'EXPO_PUBLIC_VOICE_BASE_URL=https://3040--dev.example.com',
            ].join('\n'),
        );

        const disallowed = collectDisallowedLocalDevUrls(
            { EXPO_PUBLIC_VOICE_BASE_URL: 'https://voice.happy-next.com' },
            [dir],
        );

        expect(disallowed).toEqual([
            'https://3031--dev.example.com',
            'https://3040--dev.example.com',
        ]);
    });

    it('rejects a production bundle containing a leaked local dev URL', () => {
        const dir = makeTempDir();
        fs.writeFileSync(
            path.join(dir, '.env'),
            'EXPO_PUBLIC_HAPPY_SERVER_URL=https://3031--dev.example.com\n',
        );
        const bundle = path.join(dir, 'index.hbc');
        fs.writeFileSync(bundle, Buffer.from('...normalizeUrl("https://3031--dev.example.com")...'));

        expect(() => assertCleanProductionBundle(bundle, {}, [dir])).toThrow(
            /contains local dev URL\(s\): https:\/\/3031--dev\.example\.com/,
        );
    });

    it('rejects production env when EXPO_PUBLIC_HAPPY_SERVER_URL is set', () => {
        const dir = makeTempDir();
        const bundle = path.join(dir, 'index.hbc');
        fs.writeFileSync(bundle, Buffer.from('clean bundle'));

        expect(() =>
            assertCleanProductionBundle(
                bundle,
                { EXPO_PUBLIC_HAPPY_SERVER_URL: 'https://custom.example.com' },
                [dir],
            ),
        ).toThrow(/EXPO_PUBLIC_HAPPY_SERVER_URL=https:\/\/custom\.example\.com/);
    });

    it('accepts a clean production bundle without leaked dev URLs', () => {
        const dir = makeTempDir();
        fs.writeFileSync(
            path.join(dir, '.env'),
            'EXPO_PUBLIC_HAPPY_SERVER_URL=https://3031--dev.example.com\n',
        );
        const bundle = path.join(dir, 'index.hbc');
        fs.writeFileSync(bundle, Buffer.from('...https://api.happy-next.com...'));

        expect(() => assertCleanProductionBundle(bundle, {}, [dir])).not.toThrow();
    });

    it('builds per-platform export args clearing Metro cache only on the first platform', () => {
        expect(buildExportArgs('ios', '/tmp/dist-ios', true)).toEqual([
            'expo',
            'export',
            '--clear',
            '--max-workers',
            '4',
            '--platform',
            'ios',
            '--output-dir',
            '/tmp/dist-ios',
        ]);
        expect(buildExportArgs('android', '/tmp/dist-android', false)).toEqual([
            'expo',
            'export',
            '--max-workers',
            '4',
            '--platform',
            'android',
            '--output-dir',
            '/tmp/dist-android',
        ]);
    });
});
