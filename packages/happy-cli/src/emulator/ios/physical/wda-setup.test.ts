import { describe, expect, it, vi } from 'vitest'
import type { ProcessRunOptions, ProcessRunner, ProcessRunResult } from '../types'
import {
    buildDefaultWdaBundleId,
    buildWdaXcodebuildArgs,
    findBuiltXctestrun,
    parseCodeSigningIdentities,
    patchWdaProjectBundleId,
    selectCodeSigningTeamId,
    setupWda,
} from './wda-setup'

const SAMPLE_PBXPROJ = `
/* Begin XCBuildConfiguration section */
        AAA111 /* Debug */ = {
            isa = XCBuildConfiguration;
            buildSettings = {
                INFOPLIST_FILE = WebDriverAgentLib/Info.plist;
                PRODUCT_BUNDLE_IDENTIFIER = com.facebook.WebDriverAgentLib;
                PRODUCT_NAME = "$(TARGET_NAME)";
            };
            name = Debug;
        };
        BBB222 /* Debug */ = {
            isa = XCBuildConfiguration;
            buildSettings = {
                INFOPLIST_FILE = WebDriverAgentRunner/Info.plist;
                PRODUCT_BUNDLE_IDENTIFIER = com.facebook.WebDriverAgentRunner;
                PRODUCT_NAME = "$(TARGET_NAME)";
            };
            name = Debug;
        };
        CCC333 /* Release */ = {
            isa = XCBuildConfiguration;
            buildSettings = {
                INFOPLIST_FILE = WebDriverAgentRunner/Info.plist;
                PRODUCT_BUNDLE_IDENTIFIER = "com.facebook.WebDriverAgentRunner";
                PRODUCT_NAME = "$(TARGET_NAME)";
            };
            name = Release;
        };
/* End XCBuildConfiguration section */
`

function okResult(stdout = '', stderr = ''): ProcessRunResult {
    return { code: 0, signal: null, stdout, stderr, timedOut: false }
}

describe('wda-setup helpers', () => {
    it('parses security find-identity output, skips expired certificates, and prefers Apple Development', () => {
        const output = [
            '  1) 1111111111111111111111111111111111111111 "Apple Distribution: Acme Corp (DIST123456)"',
            '  2) 2222222222222222222222222222222222222222 "Apple Development: Expired User (EXPI999999)" (CSSMERR_TP_CERT_EXPIRED)',
            '  3) 3333333333333333333333333333333333333333 "Apple Development: Alice Dev (AB12CD34EF)"',
            '  4) 4444444444444444444444444444444444444444 "iPhone Developer: Legacy Dev (LEG0001234)"',
            '     4 valid identities found',
        ].join('\n')

        const parsed = parseCodeSigningIdentities(output)
        expect(parsed).toHaveLength(3)
        expect(parsed.map((i) => i.teamId)).toEqual(['DIST123456', 'AB12CD34EF', 'LEG0001234'])
        expect(parsed[1].isAppleDevelopment).toBe(true)

        expect(selectCodeSigningTeamId(parsed)).toBe('AB12CD34EF')
        expect(selectCodeSigningTeamId([parsed[0], parsed[2]])).toBe('LEG0001234')
        expect(selectCodeSigningTeamId([parsed[0]])).toBe('DIST123456')
        expect(selectCodeSigningTeamId([])).toBeUndefined()
    })

    it('patches WebDriverAgentRunner and WebDriverAgentLib bundle IDs distinctly without collision', () => {
        const runnerId = buildDefaultWdaBundleId('AB12CD34EF')
        expect(runnerId).toBe('com.happy.WebDriverAgentRunner.ab12cd34ef')

        const first = patchWdaProjectBundleId(SAMPLE_PBXPROJ, runnerId)
        expect(first.changed).toBe(true)
        expect(first.libBundleId).toBe('com.happy.WebDriverAgentRunner.ab12cd34ef.lib')
        expect(first.content).toContain(
            'PRODUCT_BUNDLE_IDENTIFIER = com.happy.WebDriverAgentRunner.ab12cd34ef;'
        )
        expect(first.content).toContain(
            'PRODUCT_BUNDLE_IDENTIFIER = com.happy.WebDriverAgentRunner.ab12cd34ef.lib;'
        )
        expect(first.content).not.toContain('com.facebook.WebDriverAgentRunner')
        expect(first.content).not.toContain('com.facebook.WebDriverAgentLib')

        // Re-running with a custom bundle ID updates previously patched targets cleanly
        const second = patchWdaProjectBundleId(first.content, 'com.acme.wda.runner')
        expect(second.changed).toBe(true)
        expect(second.content).toContain('PRODUCT_BUNDLE_IDENTIFIER = com.acme.wda.runner;')
        expect(second.content).toContain('PRODUCT_BUNDLE_IDENTIFIER = com.acme.wda.runner.lib;')
        expect(second.content).not.toContain('com.happy.WebDriverAgentRunner.ab12cd34ef')

        // Idempotent when already matching
        const third = patchWdaProjectBundleId(second.content, 'com.acme.wda.runner')
        expect(third.changed).toBe(false)

        // Rejects invalid bundle IDs
        expect(() => patchWdaProjectBundleId(SAMPLE_PBXPROJ, 'bad bundle;id')).toThrow(
            /Invalid WDA bundle identifier/
        )
    })

    it('builds xcodebuild arguments for generic iOS and specific device destinations without global bundleId override', () => {
        const genericArgs = buildWdaXcodebuildArgs({
            projectPath: '/Users/test/.happy-next/wda/WebDriverAgent/WebDriverAgent.xcodeproj',
            derivedDataPath: '/Users/test/.happy-next/wda/derived',
            teamId: 'AB12CD34EF',
        })
        expect(genericArgs).toEqual([
            'build-for-testing',
            '-project',
            '/Users/test/.happy-next/wda/WebDriverAgent/WebDriverAgent.xcodeproj',
            '-scheme',
            'WebDriverAgentRunner',
            '-destination',
            'generic/platform=iOS',
            '-derivedDataPath',
            '/Users/test/.happy-next/wda/derived',
            'DEVELOPMENT_TEAM=AB12CD34EF',
            'CODE_SIGN_STYLE=Automatic',
            '-allowProvisioningUpdates',
        ])
        expect(genericArgs.some((arg) => arg.startsWith('PRODUCT_BUNDLE_IDENTIFIER='))).toBe(false)

        const deviceArgs = buildWdaXcodebuildArgs({
            projectPath: '/wda/WebDriverAgent.xcodeproj',
            derivedDataPath: '/wda/derived',
            teamId: 'AB12CD34EF',
            device: '00008130-0011223344556677',
        })
        expect(deviceArgs).toContain('id=00008130-0011223344556677')
    })

    it('discovers built .xctestrun preferring iphoneos artifacts', () => {
        const found = findBuiltXctestrun(
            '/Users/test/.happy-next/wda/derived',
            (p) => p === '/Users/test/.happy-next/wda/derived/Build/Products',
            () => [
                'WebDriverAgentRunner_iphonesimulator18.2-arm64.xctestrun',
                'WebDriverAgentRunner_iphoneos18.2-arm64.xctestrun',
                'other.txt',
            ]
        )
        expect(found).toBe(
            '/Users/test/.happy-next/wda/derived/Build/Products/WebDriverAgentRunner_iphoneos18.2-arm64.xctestrun'
        )

        expect(
            findBuiltXctestrun(
                '/Users/test/.happy-next/wda/derived',
                () => false,
                () => []
            )
        ).toBeUndefined()
    })
})

describe('setupWda()', () => {
    it('rejects cleanly on non-macOS hosts', async () => {
        await expect(setupWda({ platform: 'linux' })).rejects.toThrow(/only supported on macOS/)
    })

    it('clones WDA, auto-detects Team ID, patches bundle ID, runs xcodebuild, and discovers .xctestrun', async () => {
        const homeDir = '/Users/tester'
        const wdaDir = '/Users/tester/.happy-next/wda/WebDriverAgent'
        const pbxprojPath = `${wdaDir}/WebDriverAgent.xcodeproj/project.pbxproj`
        const derivedDataPath = '/Users/tester/.happy-next/wda/derived'
        const productsDir = `${derivedDataPath}/Build/Products`

        const existingPaths = new Set<string>(['/opt/homebrew/bin/iproxy'])
        const writtenFiles = new Map<string, string>()
        const calls: Array<{ program: string; args: readonly string[] }> = []

        const runner: ProcessRunner = vi.fn(async (opts: ProcessRunOptions) => {
            calls.push({ program: opts.program, args: opts.args })
            if (opts.program === 'security') {
                return okResult(
                    '  1) 3333333333333333333333333333333333333333 "Apple Development: Alice (TEAM998877)"\n'
                )
            }
            if (opts.program === 'git' && opts.args[0] === 'clone') {
                existingPaths.add(wdaDir)
                existingPaths.add(pbxprojPath)
                return okResult()
            }
            if (opts.program === 'xcodebuild') {
                existingPaths.add(productsDir)
                return okResult('** TEST BUILD SUCCEEDED **')
            }
            if (opts.program === 'xcrun') {
                return okResult('/usr/bin/xcodebuild')
            }
            return okResult()
        })

        const progressMessages: string[] = []
        const result = await setupWda({
            platform: 'darwin',
            homeDir,
            env: {},
            runner,
            existsSync: (p) => existingPaths.has(p),
            readdirSync: (p) =>
                p === productsDir
                    ? ['WebDriverAgentRunner_iphoneos18.2-arm64.xctestrun']
                    : [],
            readFile: async (p) => {
                expect(p).toBe(pbxprojPath)
                return SAMPLE_PBXPROJ
            },
            writeFile: async (p, content) => {
                writtenFiles.set(p, content)
            },
            mkdir: async () => {},
            onProgress: (m) => progressMessages.push(m),
        })

        expect(result).toEqual({
            ok: true,
            wdaDir,
            derivedDataPath,
            xctestrunPath: `${productsDir}/WebDriverAgentRunner_iphoneos18.2-arm64.xctestrun`,
            teamId: 'TEAM998877',
            bundleId: 'com.happy.WebDriverAgentRunner.team998877',
            iproxyAvailable: true,
            iproxyPath: '/opt/homebrew/bin/iproxy',
        })

        expect(calls.some((c) => c.program === 'security')).toBe(true)
        expect(calls.some((c) => c.program === 'git' && c.args[0] === 'clone')).toBe(true)
        const xcodeCall = calls.find((c) => c.program === 'xcodebuild')
        expect(xcodeCall?.args).toContain('DEVELOPMENT_TEAM=TEAM998877')
        expect(xcodeCall?.args).toContain('generic/platform=iOS')
        expect(writtenFiles.get(pbxprojPath)).toContain(
            'PRODUCT_BUNDLE_IDENTIFIER = com.happy.WebDriverAgentRunner.team998877;'
        )
        expect(writtenFiles.get(pbxprojPath)).toContain(
            'PRODUCT_BUNDLE_IDENTIFIER = com.happy.WebDriverAgentRunner.team998877.lib;'
        )
        expect(progressMessages.length).toBeGreaterThan(0)
    })

    it('reuses existing repo without git pull unless --update is passed, and honors explicit flags', async () => {
        const wdaDir = '/custom/wda'
        const pbxprojPath = `${wdaDir}/WebDriverAgent.xcodeproj/project.pbxproj`
        const derivedDataPath = '/Users/tester/.happy-next/wda/derived'
        const productsDir = `${derivedDataPath}/Build/Products`

        const existingPaths = new Set<string>([wdaDir, pbxprojPath, productsDir])
        const calls: Array<{ program: string; args: readonly string[] }> = []

        const runner: ProcessRunner = vi.fn(async (opts: ProcessRunOptions) => {
            calls.push({ program: opts.program, args: opts.args })
            if (opts.program === 'which') {
                return { code: 1, signal: null, stdout: '', stderr: '', timedOut: false }
            }
            return okResult()
        })

        const result = await setupWda({
            platform: 'darwin',
            homeDir: '/Users/tester',
            env: {},
            teamId: 'CUSTOM1234',
            bundleId: 'com.myorg.wda.runner',
            device: '00008130-ABCD',
            wdaDir,
            update: true,
            runner,
            existsSync: (p) => existingPaths.has(p),
            readdirSync: (p) =>
                p === productsDir ? ['WebDriverAgentRunner_iphoneos18.4-arm64.xctestrun'] : [],
            readFile: async () => SAMPLE_PBXPROJ,
            writeFile: async () => {},
            mkdir: async () => {},
        })

        expect(calls.some((c) => c.program === 'security')).toBe(false)
        expect(calls.some((c) => c.program === 'git' && c.args.includes('pull'))).toBe(true)
        const xcodeCall = calls.find((c) => c.program === 'xcodebuild')
        expect(xcodeCall?.args).toContain('id=00008130-ABCD')
        expect(xcodeCall?.args).toContain('DEVELOPMENT_TEAM=CUSTOM1234')
        expect(result).toMatchObject({
            ok: true,
            wdaDir,
            teamId: 'CUSTOM1234',
            bundleId: 'com.myorg.wda.runner',
            iproxyAvailable: false,
        })
    })
})
