/**
 * One-click macOS WebDriverAgent (WDA) clone, bundle ID patching, code signing,
 * and `xcodebuild build-for-testing` setup helper (`happy emulator setup-wda`).
 *
 * Output artifacts are written to `~/.happy-next/wda/derived` by default so
 * `WdaRuntimeManager` auto-discovers `~/.happy-next/wda/derived/Build/Products/*.xctestrun`
 * with zero extra configuration.
 */

import { X509Certificate } from 'node:crypto'
import { existsSync as fsExistsSync, readdirSync as fsReaddirSync } from 'node:fs'
import {
    mkdir as fsMkdir,
    readFile as fsReadFile,
    writeFile as fsWriteFile,
} from 'node:fs/promises'
import { homedir as osHomedir, platform as osPlatform } from 'node:os'
import { dirname, join } from 'node:path'
import { IosEmulatorError } from '../errors'
import { defaultProcessRunner } from '../process-runner'
import type { ProcessRunner } from '../types'
import { probePhysicalIosTools } from './wda-runtime'

export const DEFAULT_WDA_REPO_URL = 'https://github.com/appium/WebDriverAgent.git'
export const DEFAULT_WDA_XCODEBUILD_TIMEOUT_MS = 10 * 60_000
const DEFAULT_GIT_TIMEOUT_MS = 5 * 60_000
const DEFAULT_SECURITY_TIMEOUT_MS = 15_000
const MAX_ERROR_OUTPUT_CHARS = 4_096

export interface CodeSigningIdentity {
    hash: string
    name: string
    teamId: string
    isAppleDevelopment: boolean
}

export interface WdaSetupOptions {
    teamId?: string
    bundleId?: string
    device?: string
    wdaDir?: string
    derivedDataPath?: string
    repoUrl?: string
    update?: boolean
    platform?: NodeJS.Platform
    env?: NodeJS.ProcessEnv
    homeDir?: string
    runner?: ProcessRunner
    existsSync?: (path: string) => boolean
    readdirSync?: (path: string) => string[]
    readFile?: (path: string) => Promise<string>
    writeFile?: (path: string, content: string) => Promise<void>
    mkdir?: (path: string) => Promise<void>
    xcodebuildTimeoutMs?: number
    onProgress?: (message: string) => void
}

export interface WdaSetupResult {
    ok: true
    wdaDir: string
    derivedDataPath: string
    xctestrunPath: string
    teamId: string
    bundleId: string
    iproxyAvailable: boolean
    iproxyPath?: string
}

export interface BuildWdaXcodebuildArgsOptions {
    projectPath: string
    derivedDataPath: string
    teamId: string
    device?: string
}

function defaultReaddirNames(path: string): string[] {
    return fsReaddirSync(path)
}

function tailOutput(stdout: string, stderr: string): string {
    const combined = [stderr.trim(), stdout.trim()].filter(Boolean).join('\n').trim()
    if (combined.length <= MAX_ERROR_OUTPUT_CHARS) {
        return combined
    }
    return combined.slice(combined.length - MAX_ERROR_OUTPUT_CHARS)
}

const PEM_CERT_RE = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g

/**
 * Extracts the Apple Developer Team ID from the X.509 `OU` (Organizational Unit) field
 * of PEM certificates returned by `security find-certificate -a -p`.
 *
 * Note: For `Apple Development: Name (XXXXXXXXXX)` certificates, the 10-char ID in CN
 * parentheses is the personal certificate/user ID, whereas the actual Apple Developer
 * Team ID lives in `OU=...`.
 */
export function parseTeamIdFromPemCertificates(
    pemOutput: string,
    nowMs: number = Date.now()
): string | undefined {
    const matches = pemOutput.match(PEM_CERT_RE)
    if (!matches || matches.length === 0) {
        return undefined
    }

    const candidates: Array<{ cn: string; teamId: string; isAppleDevelopment: boolean }> = []
    for (const pem of matches) {
        try {
            const cert = new X509Certificate(pem)
            const validToMs = Date.parse(cert.validTo)
            if (Number.isFinite(validToMs) && validToMs < nowMs) {
                continue
            }
            const subject = cert.subject
            const ouMatch = subject.match(/(?:^|\n|\/)OU=([A-Za-z0-9]{10})(?:$|\n|\/)/)
            if (!ouMatch) {
                continue
            }
            const cnMatch = subject.match(/(?:^|\n|\/)CN=([^\n/]+)/)
            const cn = cnMatch ? cnMatch[1].trim() : ''
            candidates.push({
                cn,
                teamId: ouMatch[1].toUpperCase(),
                isAppleDevelopment: /^Apple Development:/i.test(cn),
            })
        } catch {
            // Skip malformed PEM blocks
        }
    }

    const appleDev = candidates.find((c) => c.isAppleDevelopment)
    if (appleDev) {
        return appleDev.teamId
    }
    const legacyDev = candidates.find((c) => /^(?:iPhone|iOS|Mac) Developer:/i.test(c.cn))
    if (legacyDev) {
        return legacyDev.teamId
    }
    return candidates[0]?.teamId
}

/**
 * Parses `security find-identity -v -p codesigning` output into valid signing identities
 * containing a 10-character alphanumeric Apple Team ID.
 */
export function parseCodeSigningIdentities(output: string): CodeSigningIdentity[] {
    const identities: CodeSigningIdentity[] = []
    const lines = output.split(/\r?\n/)

    for (const line of lines) {
        const match = line.match(/^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"(.*)$/)
        if (!match) {
            continue
        }
        const [, hash, name, suffix] = match
        if (/CSSMERR_/i.test(suffix)) {
            continue
        }
        const teamMatch = name.match(/\(([A-Za-z0-9]{10})\)\s*$/)
        if (!teamMatch) {
            continue
        }
        identities.push({
            hash,
            name,
            teamId: teamMatch[1].toUpperCase(),
            isAppleDevelopment: /^Apple Development:/i.test(name),
        })
    }

    return identities
}

/**
 * Picks the best Team ID from parsed codesigning identities, preferring
 * `Apple Development:` certificates, then legacy `iPhone/iOS/Mac Developer:`,
 * then any remaining valid signing identity.
 */
export function selectCodeSigningTeamId(
    identities: readonly CodeSigningIdentity[]
): string | undefined {
    const appleDev = identities.find((item) => item.isAppleDevelopment)
    if (appleDev) {
        return appleDev.teamId
    }
    const legacyDev = identities.find((item) => /^(?:iPhone|iOS|Mac) Developer:/i.test(item.name))
    if (legacyDev) {
        return legacyDev.teamId
    }
    return identities[0]?.teamId
}

/**
 * Computes the default unique Runner bundle identifier for a given Apple Team ID.
 */
export function buildDefaultWdaBundleId(teamId: string): string {
    return `com.happy.WebDriverAgentRunner.${teamId.trim().toLowerCase()}`
}

/**
 * Updates `WebDriverAgent.xcodeproj/project.pbxproj` so that `WebDriverAgentRunner`
 * uses `runnerBundleId` and `WebDriverAgentLib` uses a distinct `${runnerBundleId}.lib`
 * identifier. Patching the project avoids passing a global `PRODUCT_BUNDLE_IDENTIFIER`
 * override to `xcodebuild`, which would cause Runner and Lib targets to collide.
 */
export function patchWdaProjectBundleId(
    pbxprojContent: string,
    runnerBundleId: string
): { content: string; changed: boolean; libBundleId: string } {
    const normalizedRunnerId = runnerBundleId.trim()
    if (!normalizedRunnerId || /[\s;"']/u.test(normalizedRunnerId)) {
        throw new IosEmulatorError(
            'emulator_invalid_argument',
            `Invalid WDA bundle identifier "${runnerBundleId}".`
        )
    }

    const libBundleId = `${normalizedRunnerId}.lib`
    let patchedBlock = false

    const blockUpdated = pbxprojContent.replace(
        /(buildSettings\s*=\s*\{)([\s\S]*?)(\};)/g,
        (fullMatch, open: string, body: string, close: string) => {
            const isRunner =
                /INFOPLIST_FILE\s*=\s*"?WebDriverAgentRunner\/Info\.plist"?;/i.test(body) ||
                /PRODUCT_BUNDLE_IDENTIFIER\s*=\s*"?com\.facebook\.WebDriverAgentRunner"?;/i.test(
                    body
                )
            const isLib =
                !isRunner &&
                (/INFOPLIST_FILE\s*=\s*"?WebDriverAgentLib\/Info\.plist"?;/i.test(body) ||
                    /PRODUCT_BUNDLE_IDENTIFIER\s*=\s*"?com\.facebook\.WebDriverAgentLib"?;/i.test(
                        body
                    ))

            if (!isRunner && !isLib) {
                return fullMatch
            }
            if (!/PRODUCT_BUNDLE_IDENTIFIER\s*=/.test(body)) {
                return fullMatch
            }
            patchedBlock = true
            const targetBundleId = isRunner ? normalizedRunnerId : libBundleId
            const nextBody = body.replace(
                /(PRODUCT_BUNDLE_IDENTIFIER\s*=\s*)"?[^";]+"?;/g,
                `$1${targetBundleId};`
            )
            return `${open}${nextBody}${close}`
        }
    )

    if (patchedBlock) {
        return {
            content: blockUpdated,
            changed: blockUpdated !== pbxprojContent,
            libBundleId,
        }
    }

    const fallbackUpdated = pbxprojContent
        .replace(
            /(PRODUCT_BUNDLE_IDENTIFIER\s*=\s*)"?com\.facebook\.WebDriverAgentRunner"?;/g,
            `$1${normalizedRunnerId};`
        )
        .replace(
            /(PRODUCT_BUNDLE_IDENTIFIER\s*=\s*)"?com\.facebook\.WebDriverAgentLib"?;/g,
            `$1${libBundleId};`
        )

    return {
        content: fallbackUpdated,
        changed: fallbackUpdated !== pbxprojContent,
        libBundleId,
    }
}

/**
 * Builds the `xcodebuild build-for-testing` argument list for WebDriverAgentRunner.
 */
export function buildWdaXcodebuildArgs(options: BuildWdaXcodebuildArgsOptions): string[] {
    const destination = options.device?.trim()
        ? `id=${options.device.trim()}`
        : 'generic/platform=iOS'
    return [
        'build-for-testing',
        '-project',
        options.projectPath,
        '-scheme',
        'WebDriverAgentRunner',
        '-destination',
        destination,
        '-derivedDataPath',
        options.derivedDataPath,
        `DEVELOPMENT_TEAM=${options.teamId}`,
        'CODE_SIGN_STYLE=Automatic',
        '-allowProvisioningUpdates',
    ]
}

/**
 * Scans `<derivedDataPath>/Build/Products` for a built `.xctestrun` file,
 * preferring `iphoneos` artifacts when multiple exist (matching `wda-runtime.ts`).
 */
export function findBuiltXctestrun(
    derivedDataPath: string,
    existsFn: (path: string) => boolean = fsExistsSync,
    readdirFn: (path: string) => string[] = defaultReaddirNames
): string | undefined {
    const productsDir = join(derivedDataPath, 'Build', 'Products')
    if (!existsFn(productsDir)) {
        return undefined
    }
    try {
        const entries = readdirFn(productsDir)
            .filter((name) => name.endsWith('.xctestrun'))
            .sort()
        if (entries.length === 0) {
            return undefined
        }
        const preferred =
            entries.find((name) => /iphoneos/i.test(name)) ?? entries[entries.length - 1]
        return join(productsDir, preferred)
    } catch {
        return undefined
    }
}

/**
 * Clones/updates Appium WebDriverAgent, patches unique Runner & Lib bundle IDs,
 * and runs `xcodebuild build-for-testing` with automatic signing so physical iOS
 * devices can launch WDA immediately via `test-without-building`.
 */
export async function setupWda(options: WdaSetupOptions = {}): Promise<WdaSetupResult> {
    const hostPlatform = options.platform ?? osPlatform()
    if (hostPlatform !== 'darwin') {
        throw new IosEmulatorError(
            'emulator_not_macos',
            'WebDriverAgent setup (`happy emulator setup-wda`) is only supported on macOS with Xcode.'
        )
    }

    const env = options.env ?? process.env
    const homeDir = options.homeDir ?? osHomedir()
    const runner = options.runner ?? defaultProcessRunner
    const existsFn = options.existsSync ?? fsExistsSync
    const readdirFn = options.readdirSync ?? defaultReaddirNames
    const readFileFn = options.readFile ?? ((p: string) => fsReadFile(p, 'utf8'))
    const writeFileFn =
        options.writeFile ?? ((p: string, content: string) => fsWriteFile(p, content, 'utf8'))
    const mkdirFn =
        options.mkdir ??
        (async (p: string) => {
            await fsMkdir(p, { recursive: true })
        })
    const progress = options.onProgress ?? (() => {})

    const wdaDir = options.wdaDir?.trim() || join(homeDir, '.happy-next', 'wda', 'WebDriverAgent')
    const derivedDataPath =
        options.derivedDataPath?.trim() || join(homeDir, '.happy-next', 'wda', 'derived')
    const repoUrl = options.repoUrl?.trim() || DEFAULT_WDA_REPO_URL

    // 1. Resolve Apple Development Team ID
    let teamId = options.teamId?.trim()
    if (!teamId) {
        progress('Detecting Apple code signing identity...')
        // Prefer X.509 certificate OU field (true Apple Developer Team ID; CN parentheses hold personal ID)
        for (const certFilter of ['Apple Development', 'Developer']) {
            const certRes = await runner({
                program: 'security',
                args: ['find-certificate', '-a', '-c', certFilter, '-p'],
                env,
                timeoutMs: DEFAULT_SECURITY_TIMEOUT_MS,
            })
            if (certRes.code === 0 && !certRes.timedOut && certRes.stdout) {
                const parsedOuTeamId = parseTeamIdFromPemCertificates(certRes.stdout)
                if (parsedOuTeamId) {
                    teamId = parsedOuTeamId
                    break
                }
            }
        }
        if (!teamId) {
            const identityRes = await runner({
                program: 'security',
                args: ['find-identity', '-v', '-p', 'codesigning'],
                env,
                timeoutMs: DEFAULT_SECURITY_TIMEOUT_MS,
            })
            if (identityRes.code !== 0 || identityRes.timedOut) {
                throw new IosEmulatorError(
                    'emulator_helper_failed',
                    `Failed to inspect macOS keychain signing identities via \`security find-identity\`. Pass --team-id <TEAM_ID> explicitly.\n${tailOutput(identityRes.stdout, identityRes.stderr)}`
                )
            }
            const identities = parseCodeSigningIdentities(identityRes.stdout)
            teamId = selectCodeSigningTeamId(identities)
        }
        if (!teamId) {
            throw new IosEmulatorError(
                'emulator_helper_failed',
                'No valid Apple code signing certificate with a Team ID was found in your keychain. Sign in to Xcode > Settings > Accounts with your Apple ID (or pass --team-id <TEAM_ID>).'
            )
        }
    }

    const bundleId = options.bundleId?.trim() || buildDefaultWdaBundleId(teamId)
    if (/[\s;"']/u.test(bundleId)) {
        throw new IosEmulatorError(
            'emulator_invalid_argument',
            `Invalid bundle identifier "${bundleId}".`
        )
    }

    // 2. Ensure WebDriverAgent source repository exists
    if (!existsFn(wdaDir)) {
        progress(`Cloning WebDriverAgent into ${wdaDir}...`)
        await mkdirFn(dirname(wdaDir))
        const cloneRes = await runner({
            program: 'git',
            args: ['clone', '--depth', '1', repoUrl, wdaDir],
            env,
            timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
        })
        if (cloneRes.code !== 0 || cloneRes.timedOut) {
            throw new IosEmulatorError(
                'emulator_helper_failed',
                `Failed to clone WebDriverAgent from ${repoUrl}.\n${tailOutput(cloneRes.stdout, cloneRes.stderr)}`
            )
        }
    } else if (options.update) {
        progress(`Updating WebDriverAgent in ${wdaDir}...`)
        const pullRes = await runner({
            program: 'git',
            args: ['-C', wdaDir, 'pull', '--ff-only'],
            env,
            timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
        })
        if (pullRes.code !== 0 || pullRes.timedOut) {
            throw new IosEmulatorError(
                'emulator_helper_failed',
                `Failed to update WebDriverAgent in ${wdaDir} via \`git pull --ff-only\`.\n${tailOutput(pullRes.stdout, pullRes.stderr)}`
            )
        }
    } else {
        progress(`Reusing existing WebDriverAgent repository at ${wdaDir}.`)
    }

    const projectPath = join(wdaDir, 'WebDriverAgent.xcodeproj')
    const pbxprojPath = join(projectPath, 'project.pbxproj')
    if (!existsFn(pbxprojPath)) {
        throw new IosEmulatorError(
            'emulator_helper_failed',
            `WebDriverAgent Xcode project not found at ${pbxprojPath}. Remove ${wdaDir} or pass --wda-dir <path>.`
        )
    }

    // 3. Patch Runner and Lib bundle IDs in project.pbxproj so they never collide
    progress(`Configuring bundle ID ${bundleId} (Team ${teamId})...`)
    const originalPbxproj = await readFileFn(pbxprojPath)
    const patched = patchWdaProjectBundleId(originalPbxproj, bundleId)
    if (patched.changed) {
        await writeFileFn(pbxprojPath, patched.content)
    }

    // 4. Build WebDriverAgentRunner for testing into derivedDataPath
    await mkdirFn(derivedDataPath)
    const xcodeArgs = buildWdaXcodebuildArgs({
        projectPath,
        derivedDataPath,
        teamId,
        device: options.device,
    })
    progress(
        `Building WebDriverAgentRunner with xcodebuild (destination: ${options.device?.trim() ? `id=${options.device.trim()}` : 'generic/platform=iOS'})...`
    )
    const buildRes = await runner({
        program: 'xcodebuild',
        args: xcodeArgs,
        env,
        timeoutMs: options.xcodebuildTimeoutMs ?? DEFAULT_WDA_XCODEBUILD_TIMEOUT_MS,
    })
    if (buildRes.code !== 0 || buildRes.timedOut) {
        const detail = tailOutput(buildRes.stdout, buildRes.stderr)
        throw new IosEmulatorError(
            'emulator_helper_failed',
            buildRes.timedOut
                ? `xcodebuild build-for-testing timed out.\n${detail}`
                : `xcodebuild build-for-testing failed (exit code ${buildRes.code ?? 'unknown'}). Ensure Xcode is configured with Team ${teamId} and automatic signing.\n${detail}`
        )
    }

    // 5. Discover generated .xctestrun artifact
    const xctestrunPath = findBuiltXctestrun(derivedDataPath, existsFn, readdirFn)
    if (!xctestrunPath) {
        throw new IosEmulatorError(
            'emulator_helper_failed',
            `xcodebuild succeeded, but no .xctestrun file was found under ${join(derivedDataPath, 'Build', 'Products')}.`
        )
    }

    // 6. Probe iproxy availability so the caller knows if USB port forwarding is ready
    const tools = await probePhysicalIosTools({
        platform: hostPlatform,
        env,
        homeDir,
        runner,
        existsSync: existsFn,
        readdirSync: readdirFn,
    })

    return {
        ok: true,
        wdaDir,
        derivedDataPath,
        xctestrunPath,
        teamId,
        bundleId,
        iproxyAvailable: tools.iproxyAvailable,
        ...(tools.iproxyPath ? { iproxyPath: tools.iproxyPath } : {}),
    }
}
