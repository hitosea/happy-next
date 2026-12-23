/**
 * macOS desktop control provider.
 *
 * Compiles the native Swift helper from `native/computer-use-macos/` on demand
 * (content-addressed by the SHA-256 of the source tree), signs it with a local
 * persistent self-signed identity when available (falling back to ad-hoc so TCC
 * grants stay stable across rebuilds), and speaks the helper's JSON-line control
 * protocol over a 0600 Unix domain socket with a random 32-byte bearer token.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync as fsExistsSync,
  lstatSync,
  mkdirSync as fsMkdirSync,
  mkdtempSync,
  readFileSync as fsReadFileSync,
  readdirSync as fsReaddirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync as fsWriteFileSync,
} from 'node:fs';
import net from 'node:net';
import { homedir as osHomedir, platform as osPlatform, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import type {
  ComputerHelperDiagnostic,
  ComputerPermissionId,
  ComputerPermissionState,
  ComputerPermissionsResponse,
  ComputerProviderCapabilities,
} from 'happy-wire';
import { configuration } from '@/configuration';
import { projectPath } from '@/projectPath';
import { ComputerError, errorMessage } from './errors';
import {
  NativeBridgeProvider,
  mapNativeError,
  type NativeRequestEnvelope,
} from './nativeBridge';
import {
  defaultComputerProcessRunner,
  describeProcessFailure,
  type ComputerProcessRunner,
} from './process';
import { defaultCapabilitiesForPlatform, toComputerHostPlatform } from './provider';

export const MACOS_HELPER_APP_NAME = 'Happy Next Computer Use';
export const MACOS_HELPER_BUNDLE_NAME = `${MACOS_HELPER_APP_NAME}.app`;
export const MACOS_HELPER_BINARY_NAME = 'happy-computer-macos';
export const MACOS_HELPER_SOURCE_DIR_NAME = 'computer-use-macos';
export const MACOS_HELPER_NATIVE_RELATIVE_PATH = `native/${MACOS_HELPER_SOURCE_DIR_NAME}`;
export const MACOS_TOKEN_ENV_NAME = 'HAPPY_COMPUTER_TOKEN';
export const MACOS_SIGNING_IDENTITY_NAME = 'Happy Computer Local Signing';
export const MACOS_SIGNING_IDENTITY_ENV = 'HAPPY_COMPUTER_MACOS_SIGNING_IDENTITY';
export const MACOS_SIGNING_KEYCHAIN_ENV = 'HAPPY_COMPUTER_MACOS_SIGNING_KEYCHAIN';
export const MACOS_SIGNING_KEYCHAIN_PASSWORD_FILE_ENV = 'HAPPY_COMPUTER_MACOS_SIGNING_KEYCHAIN_PASSWORD_FILE';
export const MACOS_SWIFTC_ENV = 'HAPPY_SWIFTC_PATH';
export const MACOS_NO_PERMISSION_PROMPT_ENV = 'HAPPY_COMPUTER_NO_PERMISSION_PROMPT';
export const MACOS_PERMISSION_PROMPT_COOLDOWN_MS = 60_000;
/**
 * Fixed code identifier: codesign otherwise derives it from the (temporary) file name, which
 * would change the designated requirement on every re-sign and reset TCC grants.
 */
export const MACOS_HELPER_CODE_IDENTIFIER = 'com.happy-next.computer-use';
export const MACOS_HELPER_LAUNCHER_IDENTIFIER = 'com.happy-next.computer-use.launcher';
export const MACOS_HELPER_SOURCE_DIR_ENV = 'HAPPY_COMPUTER_MACOS_SOURCE_DIR';
export const MACOS_LSREGISTER_PATH =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
export const MACOS_MDIMPORT_PATH = '/usr/bin/mdimport';

const DEFAULT_COMPILE_TIMEOUT_MS = 180_000;
const MAX_HELPER_RESPONSE_CHARS = 20 * 1024 * 1024;
const DEFAULT_SIGN_TIMEOUT_MS = 30_000;
const HELPER_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const MAX_CAPTURED_STDERR_BYTES = 8_192;

export interface MacOSHelperPaths {
  homeDir: string;
  computerDir: string;
  appBundlePath: string;
  contentsDir: string;
  macOSDir: string;
  infoPlistPath: string;
  pkgInfoPath: string;
  isAppBundle: boolean;
  binDir: string;
  binaryPath: string;
  hashPath: string;
  signaturePath: string;
  sourceDir: string;
  keychainPath: string;
  keychainPasswordPath: string;
}

export interface MacOSHelperEnsureOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  appBundlePath?: string;
  binDir?: string;
  binaryPath?: string;
  sourceDir?: string;
  swiftcPath?: string;
  smallFrameworks?: boolean;
  env?: NodeJS.ProcessEnv;
  runner?: ComputerProcessRunner;
  compileTimeoutMs?: number;
  signTimeoutMs?: number;
  now?: () => number;
  existsSync?: (path: string) => boolean;
  readFileSync?: (path: string, encoding: BufferEncoding) => string;
  writeFileSync?: (path: string, data: string, encoding: BufferEncoding) => void;
  mkdirSync?: (path: string, options?: { recursive?: boolean }) => void;
  readdirSync?: (path: string) => string[];
  statSync?: (path: string) => { isDirectory(): boolean; isFile(): boolean; size: number };
  sign?: boolean;
  createSigningIdentity?: boolean;
  adHocFallback?: boolean;
  preferredIdentity?: string;
  keychainPath?: string;
}

export interface MacOSSigningIdentityResult {
  available: boolean;
  identity: string | null;
  /** SHA-1 of the signing certificate; codesign resolves untrusted self-signed identities only by hash. */
  signingHash?: string | null;
  keychainPath: string | null;
  reason?: string;
  created?: boolean;
}

export interface MacOSSigningResult {
  signed: boolean;
  adHoc: boolean;
  identity: string | null;
  signatureStatus: string;
  reason?: string;
}

export interface MacOSHelperProbeOptions extends MacOSHelperEnsureOptions {}

const SWIFT_FRAMEWORKS = [
  'Foundation',
  'AppKit',
  'ApplicationServices',
  'CoreGraphics',
  'CoreMedia',
  'CoreVideo',
  'ScreenCaptureKit',
  'VideoToolbox',
  'Carbon',
  'Security',
  'IOKit',
  'UniformTypeIdentifiers',
  'Cocoa',
] as const;

export function resolveMacOSHelperSourceDir(
  options: Pick<MacOSHelperEnsureOptions, 'sourceDir' | 'env'> = {},
): string {
  const env = options.env ?? process.env;
  return (
    options.sourceDir?.trim() ||
    env[MACOS_HELPER_SOURCE_DIR_ENV]?.trim() ||
    join(projectPath(), 'native', MACOS_HELPER_SOURCE_DIR_NAME)
  );
}

export function buildMacOSHelperInfoPlist(options: {
  bundleName?: string;
  executableName?: string;
  bundleIdentifier?: string;
  shortVersion?: string;
  bundleVersion?: string;
} = {}): string {
  const bundleName = options.bundleName ?? MACOS_HELPER_APP_NAME;
  const executableName = options.executableName ?? MACOS_HELPER_APP_NAME;
  const bundleIdentifier = options.bundleIdentifier ?? MACOS_HELPER_CODE_IDENTIFIER;
  const shortVersion = options.shortVersion ?? '1.0.0';
  const bundleVersion = options.bundleVersion ?? '1';
  const escapeXml = (value: string): string =>
    value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>CFBundleName</key>',
    `  <string>${escapeXml(bundleName)}</string>`,
    '  <key>CFBundleDisplayName</key>',
    `  <string>${escapeXml(bundleName)}</string>`,
    '  <key>CFBundleExecutable</key>',
    `  <string>${escapeXml(executableName)}</string>`,
    '  <key>CFBundleIdentifier</key>',
    `  <string>${escapeXml(bundleIdentifier)}</string>`,
    '  <key>CFBundlePackageType</key>',
    '  <string>APPL</string>',
    '  <key>CFBundleShortVersionString</key>',
    `  <string>${escapeXml(shortVersion)}</string>`,
    '  <key>CFBundleVersion</key>',
    `  <string>${escapeXml(bundleVersion)}</string>`,
    '  <key>CFBundleIconFile</key>',
    '  <string>AppIcon</string>',
    '  <key>LSUIElement</key>',
    '  <true/>',
    '  <key>NSPrincipalClass</key>',
    '  <string>NSApplication</string>',
    '  <key>NSHighResolutionCapable</key>',
    '  <true/>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export const MACOS_HELPER_PKG_INFO = 'APPL????';

function isAppBundleExecutablePath(filePath: string): boolean {
  return /\.app[\\/]+Contents[\\/]+MacOS[\\/]+[^\\/]+$/i.test(filePath);
}

export function resolveMacOSHelperPaths(
  options: Pick<
    MacOSHelperEnsureOptions,
    'homeDir' | 'appBundlePath' | 'binDir' | 'binaryPath' | 'sourceDir' | 'env' | 'keychainPath'
  > = {},
): MacOSHelperPaths {
  const home = options.homeDir ?? osHomedir();
  // Cache and signing directories always derive from configuration.happyHomeDir unless
  // a test explicitly overrides the legacy homeDir.
  const happyHome = options.homeDir ? join(home, '.happy-next') : configuration.happyHomeDir;
  const computerDir = join(happyHome, 'computer');
  const sourceDir = resolveMacOSHelperSourceDir(options);
  const signingDir = join(computerDir, 'signing');

  let appBundlePath: string;
  let binaryPath: string;
  let isAppBundle: boolean;

  if (options.binaryPath) {
    binaryPath = options.binaryPath;
    if (isAppBundleExecutablePath(binaryPath)) {
      appBundlePath = dirname(dirname(dirname(binaryPath)));
      isAppBundle = true;
    } else if (options.appBundlePath) {
      appBundlePath = options.appBundlePath;
      isAppBundle = false;
    } else {
      appBundlePath = join(dirname(binaryPath), MACOS_HELPER_BUNDLE_NAME);
      isAppBundle = false;
    }
  } else {
    appBundlePath =
      options.appBundlePath ??
      (options.binDir
        ? join(options.binDir, MACOS_HELPER_BUNDLE_NAME)
        : join(computerDir, MACOS_HELPER_BUNDLE_NAME));
    binaryPath = join(appBundlePath, 'Contents', 'MacOS', MACOS_HELPER_APP_NAME);
    isAppBundle = true;
  }

  const contentsDir = join(appBundlePath, 'Contents');
  const macOSDir = join(contentsDir, 'MacOS');
  const infoPlistPath = join(contentsDir, 'Info.plist');
  const pkgInfoPath = join(contentsDir, 'PkgInfo');
  const stampBase = isAppBundle ? appBundlePath : binaryPath;

  return {
    homeDir: home,
    computerDir,
    appBundlePath,
    contentsDir,
    macOSDir,
    infoPlistPath,
    pkgInfoPath,
    isAppBundle,
    binDir: dirname(binaryPath),
    binaryPath,
    hashPath: `${stampBase}.sha256`,
    signaturePath: `${stampBase}.signature`,
    sourceDir,
    keychainPath: options.keychainPath ?? join(signingDir, 'signing.keychain-db'),
    keychainPasswordPath: join(signingDir, 'signing.password'),
  };
}

function listSourceFilesSync(
  rootDir: string,
  options: Pick<MacOSHelperEnsureOptions, 'readdirSync' | 'statSync'> = {},
): string[] {
  const readdir = options.readdirSync ?? ((dir: string) => fsReaddirSync(dir));
  const stat = options.statSync ?? ((path: string) => statSync(path));
  const files: string[] = [];
  const visit = (dir: string): void => {
    const entries = readdir(dir).filter((name) => {
      if (!name || name === '.' || name === '..') return false;
      if (name === '.build' || name === '.git' || name === 'node_modules' || name === '.DS_Store') {
        return false;
      }
      return true;
    });
    for (const name of entries.sort()) {
      const full = join(dir, name);
      try {
        const info = stat(full);
        if (info.isDirectory()) {
          visit(full);
        } else if (info.isFile()) {
          files.push(full);
        }
      } catch {
        // Skip unreadable entries (broken symlinks, etc.).
      }
    }
  };
  visit(rootDir);
  return files;
}

/**
 * Hashes a source tree deterministically: sorted relative path, byte length and
 * file bytes all feed the SHA-256 digest.
 */
export function hashSourceDirectory(
  sourceDir: string,
  options: Pick<MacOSHelperEnsureOptions, 'readFileSync' | 'readdirSync' | 'statSync'> = {},
): string {
  const readFile =
    options.readFileSync ??
    ((path: string, encoding: BufferEncoding) => fsReadFileSync(path, encoding));
  const files = listSourceFilesSync(sourceDir, options);
  if (files.length === 0) {
    throw new ComputerError(
      'provider_unavailable',
      `macOS computer helper source directory is empty or missing: ${sourceDir}`,
    );
  }
  const hash = createHash('sha256');
  for (const file of files) {
    const rel = relative(sourceDir, file).replace(/\\/g, '/');
    const content = readFile(file, 'utf8');
    hash.update(rel, 'utf8');
    hash.update('\0');
    hash.update(String(Buffer.byteLength(content, 'utf8')), 'utf8');
    hash.update('\0');
    hash.update(content, 'utf8');
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function computeMacOSHelperSourceHash(
  sourceDirOrOptions: string | MacOSHelperEnsureOptions = {},
): string {
  const sourceDir =
    typeof sourceDirOrOptions === 'string'
      ? sourceDirOrOptions
      : resolveMacOSHelperSourceDir(sourceDirOrOptions);
  return typeof sourceDirOrOptions === 'string'
    ? hashSourceDirectory(sourceDir)
    : hashSourceDirectory(sourceDir, sourceDirOrOptions);
}

export function buildMacOSSwiftcArgs(
  sourceFiles: readonly string[],
  binaryPath: string,
  options: { minimalFrameworks?: boolean } = {},
): string[] {
  const frameworks = options.minimalFrameworks
    ? ['Foundation', 'AppKit', 'ApplicationServices', 'ScreenCaptureKit', 'VideoToolbox']
    : SWIFT_FRAMEWORKS;
  return [
    '-O',
    '-swift-version',
    '5',
    ...frameworks.flatMap((framework) => ['-framework', framework]),
    ...sourceFiles,
    '-o',
    binaryPath,
  ];
}

function buildSwiftcCandidates(swiftcPath?: string, env?: NodeJS.ProcessEnv): string[] {
  const raw = [swiftcPath?.trim(), env?.[MACOS_SWIFTC_ENV]?.trim(), '/usr/bin/swiftc', 'swiftc'];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of raw) {
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      out.push(candidate);
    }
  }
  return out;
}

function isBinaryHashUpToDate(
  binaryPath: string,
  hashPath: string,
  expectedHash: string,
  existsSyncFn: (path: string) => boolean,
  readFileSyncFn: (path: string, encoding: BufferEncoding) => string,
): boolean {
  if (!existsSyncFn(binaryPath) || !existsSyncFn(hashPath)) {
    return false;
  }
  try {
    return readFileSyncFn(hashPath, 'utf8').trim() === expectedHash;
  } catch {
    return false;
  }
}

const inFlightCompiles = new Map<string, Promise<string>>();

async function compileMacOSHelperBinary(options: MacOSHelperEnsureOptions): Promise<string> {
  const platform = options.platform ?? osPlatform();
  if (platform !== 'darwin') {
    throw new ComputerError(
      'provider_unavailable',
      'macOS computer helper can only be compiled on macOS.',
    );
  }
  const paths = resolveMacOSHelperPaths(options);
  const exists = options.existsSync ?? fsExistsSync;
  const readFile =
    options.readFileSync ??
    ((path: string, encoding: BufferEncoding) => fsReadFileSync(path, encoding));
  const writeFile =
    options.writeFileSync ??
    ((path: string, data: string, encoding: BufferEncoding) => fsWriteFileSync(path, data, encoding));
  const mkdir = options.mkdirSync ?? ((path: string, opts?: { recursive?: boolean }) => fsFmkdir(path, opts));
  const runner = options.runner ?? defaultComputerProcessRunner;
  const env = { ...(options.env ?? process.env) };

  if (!exists(paths.sourceDir)) {
    throw new ComputerError(
      'provider_unavailable',
      `macOS computer helper sources not found at ${paths.sourceDir}. The native/computer-use-macos backend is required.`,
    );
  }

  const expectedHash = hashSourceDirectory(paths.sourceDir, options);
  const metadataComplete =
    !paths.isAppBundle || (exists(paths.infoPlistPath) && exists(paths.pkgInfoPath));
  const binaryUpToDate =
    metadataComplete &&
    isBinaryHashUpToDate(
      paths.binaryPath,
      paths.hashPath,
      expectedHash,
      exists,
      readFile,
    );

  if (!binaryUpToDate) {
    mkdir(paths.binDir, { recursive: true });
    const buildScript = join(paths.sourceDir, 'build.sh');
    const packageSwift = join(paths.sourceDir, 'Package.swift');

    if (exists(buildScript)) {
      const result = await runner({
        program: '/bin/bash',
        args: [buildScript, paths.binaryPath],
        cwd: paths.sourceDir,
        env: { ...env, HAPPY_COMPUTER_OUTPUT: paths.binaryPath },
        timeoutMs: options.compileTimeoutMs ?? DEFAULT_COMPILE_TIMEOUT_MS,
      });
      if (result.timedOut || result.code !== 0) {
        throw new ComputerError(
          'provider_unavailable',
          `Failed to compile macOS computer helper using build.sh: ${truncateOutput(result.stderr || result.stdout || `exit ${String(result.code)}`)}`,
        );
      }
      if (!exists(paths.binaryPath)) {
        const fallbackCandidates = [
          join(paths.sourceDir, 'happy-computer-macos'),
          join(paths.sourceDir, 'build', 'happy-computer-macos'),
          join(paths.sourceDir, '.build', 'release', 'happy-computer-macos'),
        ];
        const found = fallbackCandidates.find((candidate) => exists(candidate));
        if (found) {
          cpSync(found, paths.binaryPath);
        }
      }
    } else if (exists(packageSwift)) {
      const scratchPath = paths.isAppBundle
        ? join(paths.computerDir, '.macos-build')
        : join(paths.binDir, '.macos-build');
      const result = await runner({
        program: options.swiftcPath?.trim() || env[MACOS_SWIFTC_ENV]?.trim() || 'swift',
        args: ['build', '-c', 'release', '--package-path', paths.sourceDir, '--scratch-path', scratchPath],
        cwd: paths.sourceDir,
        env,
        timeoutMs: options.compileTimeoutMs ?? DEFAULT_COMPILE_TIMEOUT_MS,
      });
      if (result.timedOut || result.code !== 0) {
        throw new ComputerError(
          'provider_unavailable',
          `Failed to compile macOS computer helper with swift build: ${truncateOutput(result.stderr || result.stdout || `exit ${String(result.code)}`)}`,
        );
      }
      const builtCandidates = [
        join(scratchPath, 'release', MACOS_HELPER_BINARY_NAME),
        join(scratchPath, 'arm64-apple-macosx', 'release', MACOS_HELPER_BINARY_NAME),
        join(scratchPath, 'x86_64-apple-macosx', 'release', MACOS_HELPER_BINARY_NAME),
        join(paths.sourceDir, '.build', 'release', MACOS_HELPER_BINARY_NAME),
        join(paths.sourceDir, '.build', 'arm64-apple-macosx', 'release', MACOS_HELPER_BINARY_NAME),
      ];
      const built = builtCandidates.find((candidate) => exists(candidate));
      if (!built) {
        throw new ComputerError(
          'provider_unavailable',
          `swift build completed but ${MACOS_HELPER_BINARY_NAME} was not produced under ${scratchPath}.`,
        );
      }
      cpSync(built, paths.binaryPath);
    } else {
      const sourceFiles = listSourceFilesSync(paths.sourceDir, options).filter((file) =>
        file.endsWith('.swift'),
      );
      if (sourceFiles.length === 0) {
        throw new ComputerError(
          'provider_unavailable',
          `macOS computer helper source directory has no .swift files: ${paths.sourceDir}`,
        );
      }
      const args = buildMacOSSwiftcArgs(sourceFiles, paths.binaryPath, {
        minimalFrameworks: options.smallFrameworks === true,
      });
      let lastFailure = '';
      let compiled = false;
      for (const candidate of buildSwiftcCandidates(options.swiftcPath, env)) {
        let result;
        try {
          result = await runner({
            program: candidate,
            args,
            cwd: paths.sourceDir,
            env,
            timeoutMs: options.compileTimeoutMs ?? DEFAULT_COMPILE_TIMEOUT_MS,
          });
        } catch (error) {
          lastFailure = describeProcessFailure(candidate, error);
          continue;
        }
        if (!result.timedOut && result.code === 0 && exists(paths.binaryPath)) {
          compiled = true;
          break;
        }
        lastFailure = result.timedOut
          ? `\`${candidate}\` timed out compiling macOS computer helper.`
          : `\`${candidate}\` failed with exit code ${String(result.code)}: ${truncateOutput(result.stderr || result.stdout)}`;
      }
      if (!compiled) {
        throw new ComputerError(
          'provider_unavailable',
          `${lastFailure || 'Failed to compile macOS computer helper.'} Install Xcode Command Line Tools (\`xcode-select --install\`) and retry.`,
        );
      }
    }
    try {
      chmodSync(paths.binaryPath, 0o755);
    } catch {
      // Best effort on non-executable filesystems.
    }
    if (paths.isAppBundle) {
      mkdir(paths.contentsDir, { recursive: true });
      writeFile(paths.infoPlistPath, buildMacOSHelperInfoPlist(), 'utf8');
      writeFile(paths.pkgInfoPath, MACOS_HELPER_PKG_INFO, 'utf8');
      const sourceIconPath = join(paths.sourceDir, 'Resources', 'AppIcon.icns');
      if (exists(sourceIconPath)) {
        const resourcesDir = join(paths.contentsDir, 'Resources');
        mkdir(resourcesDir, { recursive: true });
        try {
          copyFileSync(sourceIconPath, join(resourcesDir, 'AppIcon.icns'));
        } catch {
          // Best effort when running with mocked filesystem helpers in tests.
        }
      }
    }
    writeFile(paths.hashPath, `${expectedHash}\n`, 'utf8');
  }

  if (options.sign !== false) {
    // Never re-sign a cached helper that already verifies; signing can be slow and
    // may prompt for keychain access. Only rebuilt or invalid-signature helpers are
    // signed (atomically via a temporary copy in signMacOSHelperBinary).
    const signTarget = paths.isAppBundle ? paths.appBundlePath : paths.binaryPath;
    const needsSigning =
      !binaryUpToDate ||
      shouldRefreshHelperSignature(
        readTextFile(paths.signaturePath, options),
        (options.now ?? (() => Date.now()))(),
      ) ||
      !(await verifyMacOSHelperSignature(signTarget, options));
    if (needsSigning) {
      const signature = await signMacOSHelperBinary(signTarget, {
        ...options,
        binaryPath: paths.binaryPath,
        appBundlePath: paths.appBundlePath,
        keychainPath: paths.keychainPath,
      });
      if (signature.signed) {
        writeFile(
          paths.signaturePath,
          `${JSON.stringify({
            adHoc: signature.adHoc,
            identity: signature.identity,
            identifier: MACOS_HELPER_CODE_IDENTIFIER,
            signatureStatus: signature.signatureStatus,
            reason: signature.reason ?? null,
            signedAt: (options.now ?? (() => Date.now()))(),
          })}\n`,
          'utf8',
        );
      }
    }
  }

  if (
    paths.isAppBundle &&
    !options.binaryPath &&
    !options.appBundlePath &&
    !options.binDir
  ) {
    await ensureMacOSApplicationsShortcut(paths, {
      ...options,
      registerWithLaunchServices: !binaryUpToDate,
    });
  }

  return paths.binaryPath;
}

/**
 * Best-effort installs a lightweight launcher `.app` bundle at
 * `~/Applications/Happy Next Computer Use.app` that opens the cached `.app` bundle
 * with `--permissions`. A real bundle (rather than a symlink into hidden `~/.happy-next`)
 * is indexed by Spotlight while keeping TCC grants bound to the cached `.app` path.
 */
export async function ensureMacOSApplicationsShortcut(
  paths: Pick<MacOSHelperPaths, 'homeDir' | 'appBundlePath' | 'isAppBundle'>,
  options: Pick<MacOSHelperEnsureOptions, 'platform' | 'runner' | 'env' | 'existsSync' | 'mkdirSync'> & {
    registerWithLaunchServices?: boolean;
  } = {},
): Promise<{ linked: boolean; shortcutPath: string | null }> {
  const platform = options.platform ?? osPlatform();
  if (platform !== 'darwin' || !paths.isAppBundle) {
    return { linked: false, shortcutPath: null };
  }
  const exists = options.existsSync ?? fsExistsSync;
  if (!exists(paths.appBundlePath)) {
    return { linked: false, shortcutPath: null };
  }
  const applicationsDir = join(paths.homeDir, 'Applications');
  const shortcutPath = join(applicationsDir, MACOS_HELPER_BUNDLE_NAME);
  const contentsDir = join(shortcutPath, 'Contents');
  const macOSDir = join(contentsDir, 'MacOS');
  const resourcesDir = join(contentsDir, 'Resources');
  const infoPlistPath = join(contentsDir, 'Info.plist');
  const pkgInfoPath = join(contentsDir, 'PkgInfo');
  const launcherExecPath = join(macOSDir, MACOS_HELPER_APP_NAME);
  const escapedTarget = paths.appBundlePath.replace(/'/g, "'\\''");
  const launcherScript = `#!/bin/sh\nexec /usr/bin/open -a '${escapedTarget}' --args --permissions\n`;
  let createdOrUpdated = false;

  try {
    const mkdir = options.mkdirSync ?? ((path: string, opts?: { recursive?: boolean }) => fsMkdirSync(path, opts));
    mkdir(applicationsDir, { recursive: true });
    let canWrite = true;
    try {
      const stat = lstatSync(shortcutPath);
      if (stat.isSymbolicLink()) {
        // Migrate legacy symlink to a real Spotlight-indexable launcher bundle.
        unlinkSync(shortcutPath);
      } else if (stat.isDirectory()) {
        const existingPlist = exists(infoPlistPath) ? fsReadFileSync(infoPlistPath, 'utf8') : '';
        if (!existingPlist.includes(MACOS_HELPER_LAUNCHER_IDENTIFIER)) {
          // Respect any unrelated real bundle placed by the user in ~/Applications.
          canWrite = false;
        }
      } else {
        canWrite = false;
      }
    } catch {
      // Launcher bundle does not exist yet.
    }

    if (!canWrite) {
      return { linked: false, shortcutPath };
    }

    const currentScript = exists(launcherExecPath)
      ? (() => {
          try {
            return fsReadFileSync(launcherExecPath, 'utf8');
          } catch {
            return '';
          }
        })()
      : '';
    const iconSource = join(paths.appBundlePath, 'Contents', 'Resources', 'AppIcon.icns');
    const iconTarget = join(resourcesDir, 'AppIcon.icns');
    const needsIconCopy = exists(iconSource) && !exists(iconTarget);

    if (currentScript !== launcherScript || !exists(infoPlistPath) || !exists(pkgInfoPath) || needsIconCopy) {
      mkdir(macOSDir, { recursive: true });
      mkdir(resourcesDir, { recursive: true });
      fsWriteFileSync(
        infoPlistPath,
        buildMacOSHelperInfoPlist({
          bundleIdentifier: MACOS_HELPER_LAUNCHER_IDENTIFIER,
        }),
        'utf8',
      );
      fsWriteFileSync(pkgInfoPath, MACOS_HELPER_PKG_INFO, 'utf8');
      fsWriteFileSync(launcherExecPath, launcherScript, 'utf8');
      try {
        chmodSync(launcherExecPath, 0o755);
      } catch {
        // Best effort.
      }
      if (exists(iconSource)) {
        try {
          copyFileSync(iconSource, iconTarget);
        } catch {
          // Best effort.
        }
      }
      createdOrUpdated = true;
    }
  } catch {
    return { linked: false, shortcutPath };
  }

  const runner = options.runner ?? defaultComputerProcessRunner;
  if (createdOrUpdated && exists('/usr/bin/codesign')) {
    try {
      await runner({
        program: '/usr/bin/codesign',
        args: ['--force', '--deep', '--sign', '-', shortcutPath],
        env: options.env ?? process.env,
        timeoutMs: 10_000,
      });
    } catch {
      // Best effort.
    }
  }

  if ((createdOrUpdated || options.registerWithLaunchServices) && exists(MACOS_MDIMPORT_PATH)) {
    try {
      await runner({
        program: MACOS_MDIMPORT_PATH,
        args: [shortcutPath],
        env: options.env ?? process.env,
        timeoutMs: 5_000,
      });
    } catch {
      // Best effort: Spotlight indexing is optional.
    }
  }

  return { linked: true, shortcutPath };
}

function fsFmkdir(path: string, opts?: { recursive?: boolean }): void {
  fsMkdirSync(path, opts);
}

function truncateOutput(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 4_096 ? `...${trimmed.slice(-4_096)}` : trimmed;
}

/**
 * Ensures `~/.happy-next/computer/Happy Next Computer Use.app` exists and matches the
 * SHA-256 of the `native/computer-use-macos/` source tree. Signs the `.app` bundle after building.
 */
export async function ensureMacOSComputerBinary(
  options: MacOSHelperEnsureOptions = {},
): Promise<string> {
  const paths = resolveMacOSHelperPaths(options);
  if (
    options.runner ||
    options.sourceDir ||
    options.existsSync ||
    options.binaryPath ||
    options.appBundlePath
  ) {
    return await compileMacOSHelperBinary(options);
  }
  const existing = inFlightCompiles.get(paths.binaryPath);
  if (existing) {
    return await existing;
  }
  const promise = compileMacOSHelperBinary(options).finally(() => {
    if (inFlightCompiles.get(paths.binaryPath) === promise) {
      inFlightCompiles.delete(paths.binaryPath);
    }
  });
  inFlightCompiles.set(paths.binaryPath, promise);
  return await promise;
}

/** Extracts the SHA-1 of `identityName` from `security find-identity` output (trusted or not). */
export function parseSigningIdentityHash(output: string, identityName: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    if (!line.includes(`"${identityName}"`)) continue;
    const match = line.match(/\b([0-9A-Fa-f]{40})\b/);
    if (match) return match[1].toUpperCase();
  }
  return null;
}

/** Parses `security list-keychains` output (one quoted path per line). */
export function parseKeychainSearchList(output: string): string[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^"(.*)"$/, '$1').trim())
    .filter(Boolean);
}

/**
 * codesign only finds identities in keychains on the user search list, so append our
 * dedicated keychain (never removing or reordering existing entries). Best effort.
 */
async function ensureKeychainInUserSearchList(
  keychainPath: string,
  options: { runner?: ComputerProcessRunner; timeoutMs?: number; env?: NodeJS.ProcessEnv },
): Promise<void> {
  const listed = await runSecurityCommand('/usr/bin/security', ['list-keychains', '-d', 'user'], options);
  if (!listed.ok) return;
  const current = parseKeychainSearchList(listed.stdout);
  if (current.length === 0) return; // Refuse to rewrite a list we could not read.
  const target = resolve(keychainPath);
  if (current.some((entry) => resolve(entry) === target)) return;
  await runSecurityCommand(
    '/usr/bin/security',
    ['list-keychains', '-d', 'user', '-s', ...current, target],
    options,
  );
}

async function runSecurityCommand(
  program: string,
  args: readonly string[],
  options: { runner?: ComputerProcessRunner; timeoutMs?: number; env?: NodeJS.ProcessEnv },
): Promise<{ ok: boolean; stdout: string; stderr: string; detail: string }> {
  const runner = options.runner ?? defaultComputerProcessRunner;
  try {
    const result = await runner({
      program,
      args,
      env: options.env,
      timeoutMs: options.timeoutMs ?? DEFAULT_SIGN_TIMEOUT_MS,
    });
    const detail = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join('\n');
    return {
      ok: !result.timedOut && result.code === 0,
      stdout: result.stdout,
      stderr: result.stderr,
      detail: result.timedOut ? `\`${program}\` timed out` : detail,
    };
  } catch (error) {
    return {
      ok: false,
      stdout: '',
      stderr: errorMessage(error),
      detail: describeProcessFailure(program, error),
    };
  }
}

/** Retry stable signing for ad-hoc fallbacks at most this often (avoids per-ensure keychain work). */
const AD_HOC_RESIGN_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Decides whether an up-to-date helper should be re-signed based on the recorded signature
 * metadata: missing/legacy metadata or a different code identifier (one-time migration), or
 * an ad-hoc fallback old enough to retry the stable local identity.
 */
export function shouldRefreshHelperSignature(raw: string | null, now: number): boolean {
  if (!raw) return true;
  let parsed: { adHoc?: unknown; identifier?: unknown; signedAt?: unknown };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return true;
  }
  if (parsed.identifier !== MACOS_HELPER_CODE_IDENTIFIER) return true;
  if (parsed.adHoc === true) {
    const signedAt = typeof parsed.signedAt === 'number' ? parsed.signedAt : 0;
    return now - signedAt > AD_HOC_RESIGN_INTERVAL_MS;
  }
  return false;
}

function readTextFile(
  path: string,
  options: Pick<MacOSHelperEnsureOptions, 'readFileSync' | 'existsSync'>,
): string | null {
  const exists = options.existsSync ?? fsExistsSync;
  if (!exists(path)) return null;
  const read =
    options.readFileSync ??
    ((p: string, encoding: BufferEncoding) => fsReadFileSync(p, encoding));
  try {
    return read(path, 'utf8');
  } catch {
    return null;
  }
}

export async function readMacOSHelperSignatureStatus(
  binaryPath: string,
  options: Pick<MacOSHelperEnsureOptions, 'runner' | 'env' | 'signTimeoutMs'> = {},
): Promise<{ signed: boolean; status: string }> {
  const result = await runSecurityCommand('/usr/bin/codesign', ['-dv', '--verbose=4', binaryPath], {
    runner: options.runner,
    env: options.env,
    timeoutMs: options.signTimeoutMs,
  });
  const status = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join('\n');
  if (!result.ok && !status) {
    return { signed: false, status: result.detail || 'not signed' };
  }
  const signed = /Signature=(adhoc|[\w.-]+)/.test(status) || /Authority=/.test(status);
  return { signed, status: status || result.detail };
}

export async function isMacOSHelperSigned(
  binaryPath: string,
  options: Pick<MacOSHelperEnsureOptions, 'runner' | 'env' | 'signTimeoutMs'> = {},
): Promise<boolean> {
  const status = await readMacOSHelperSignatureStatus(binaryPath, options);
  return status.signed;
}

export async function verifyMacOSHelperSignature(
  targetPath: string,
  options: Pick<MacOSHelperEnsureOptions, 'runner' | 'env' | 'signTimeoutMs'> = {},
): Promise<boolean> {
  const isBundle = targetPath.endsWith('.app');
  const args = isBundle
    ? ['--verify', '--deep', '--strict', targetPath]
    : ['--verify', '--strict', targetPath];
  const result = await runSecurityCommand('/usr/bin/codesign', args, {
    runner: options.runner,
    env: options.env,
    timeoutMs: options.signTimeoutMs,
  });
  return result.ok;
}

/**
 * Ensures a stable local self-signed code-signing identity exists in a dedicated
 * keychain under `~/.happy-next/computer/signing/`. Returns `available: false`
 * with a reason when `security`/`openssl` cannot create one (callers then fall
 * back to an ad-hoc signature).
 */
export async function ensureStableSigningIdentity(
  options: MacOSHelperEnsureOptions = {},
): Promise<MacOSSigningIdentityResult> {
  const platform = options.platform ?? osPlatform();
  const env = options.env ?? process.env;
  const paths = resolveMacOSHelperPaths(options);
  const identityName =
    options.preferredIdentity?.trim() ||
    env[MACOS_SIGNING_IDENTITY_ENV]?.trim() ||
    MACOS_SIGNING_IDENTITY_NAME;
  const keychainPath =
    options.keychainPath?.trim() ||
    env[MACOS_SIGNING_KEYCHAIN_ENV]?.trim() ||
    paths.keychainPath;
  const passwordPath =
    env[MACOS_SIGNING_KEYCHAIN_PASSWORD_FILE_ENV]?.trim() || paths.keychainPasswordPath;

  if (platform !== 'darwin') {
    return {
      available: false,
      identity: null,
      keychainPath: null,
      reason: 'stable macOS code signing is only available on macOS',
    };
  }

  const exists = options.existsSync ?? fsExistsSync;
  const runner = options.runner ?? defaultComputerProcessRunner;
  const mkdir =
    options.mkdirSync ??
    ((path: string, opts?: { recursive?: boolean }) => fsMkdirSync(path, opts));
  const readFile =
    options.readFileSync ??
    ((path: string, encoding: BufferEncoding) => fsReadFileSync(path, encoding));
  const writeFile =
    options.writeFileSync ??
    ((path: string, data: string, encoding: BufferEncoding) => fsWriteFileSync(path, data, encoding));
  const envWith = { ...env };

  const readSavedPassword = (): string | null => {
    if (!exists(passwordPath)) return null;
    try {
      const saved = readFile(passwordPath, 'utf8').trim();
      return saved || null;
    } catch {
      return null;
    }
  };

  // Dedicated signing keychains are configured with `-lut 21600` (auto-lock on sleep,
  // screen lock, or after 6 hours). Unlock before querying or signing so subsequent
  // rebuilds never fail with errSecInteractionNotAllowed and fall back to ad-hoc.
  const savedPassword = readSavedPassword();
  if (exists(keychainPath) && savedPassword) {
    await runSecurityCommand(
      '/usr/bin/security',
      ['unlock-keychain', '-p', savedPassword, keychainPath],
      { runner, env: envWith, timeoutMs: options.signTimeoutMs },
    );
  }

  // The self-signed certificate is intentionally not trusted (trusting it needs an admin
  // prompt), so it never shows up under `find-identity -v`; list all identities instead and
  // sign by SHA-1, which codesign accepts for untrusted identities.
  const findExisting = async (): Promise<string | null> => {
    if (!exists(keychainPath)) return null;
    const listed = await runSecurityCommand(
      '/usr/bin/security',
      ['find-identity', '-p', 'codesigning', keychainPath],
      { runner, env: envWith, timeoutMs: options.signTimeoutMs },
    );
    if (!listed.ok) return null;
    return parseSigningIdentityHash(listed.stdout || listed.detail, identityName);
  };

  const existingHash = await findExisting();
  if (existingHash) {
    await ensureKeychainInUserSearchList(keychainPath, { runner, env: envWith, timeoutMs: options.signTimeoutMs });
    return { available: true, identity: identityName, signingHash: existingHash, keychainPath };
  }

  if (options.createSigningIdentity === false) {
    return {
      available: false,
      identity: null,
      keychainPath: null,
      reason: `no stable signing identity "${identityName}" found`,
    };
  }

  const password = savedPassword || randomBytes(24).toString('hex');

  const workDir = mkdtempSync(join(tmpdir(), 'happy-computer-sign-'));
  try {
    mkdir(dirname(keychainPath), { recursive: true });
    if (!exists(keychainPath)) {
      const created = await runSecurityCommand(
        '/usr/bin/security',
        ['create-keychain', '-p', password, keychainPath],
        { runner, env: envWith, timeoutMs: options.signTimeoutMs },
      );
      if (!created.ok) {
        return {
          available: false,
          identity: null,
          keychainPath: null,
          reason: `failed to create signing keychain: ${created.detail}`,
        };
      }
    }
    const settings = await runSecurityCommand(
      '/usr/bin/security',
      ['set-keychain-settings', '-lut', '21600', keychainPath],
      { runner, env: envWith, timeoutMs: options.signTimeoutMs },
    );
    if (!settings.ok) {
      return {
        available: false,
        identity: null,
        keychainPath: null,
        reason: `failed to configure signing keychain: ${settings.detail}`,
      };
    }
    const unlock = await runSecurityCommand(
      '/usr/bin/security',
      ['unlock-keychain', '-p', password, keychainPath],
      { runner, env: envWith, timeoutMs: options.signTimeoutMs },
    );
    if (!unlock.ok) {
      return {
        available: false,
        identity: null,
        keychainPath: null,
        reason: `failed to unlock signing keychain: ${unlock.detail}`,
      };
    }
    writeFile(passwordPath, `${password}\n`, 'utf8');
    try {
      chmodSync(passwordPath, 0o600);
    } catch {
      // Best effort.
    }

    const configPath = join(workDir, 'openssl.cnf');
    const keyPath = join(workDir, 'key.pem');
    const certPath = join(workDir, 'cert.pem');
    const p12Path = join(workDir, 'identity.p12');
    const p12Password = randomBytes(16).toString('hex');
    writeFile(
      configPath,
      [
        '[req]',
        'distinguished_name = dn',
        'x509_extensions = v3',
        'prompt = no',
        '[dn]',
        `CN = ${identityName}`,
        '[v3]',
        'keyUsage = critical,digitalSignature',
        'extendedKeyUsage = critical,codeSigning',
        'basicConstraints = critical,CA:FALSE',
        '',
      ].join('\n'),
      'utf8',
    );
    const openssl = exists('/usr/bin/openssl') ? '/usr/bin/openssl' : 'openssl';
    const keygen = await runSecurityCommand(
      openssl,
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '3650',
        '-subj',
        `/CN=${identityName}`,
        '-config',
        configPath,
      ],
      { runner, env: envWith, timeoutMs: options.signTimeoutMs },
    );
    if (!keygen.ok) {
      return {
        available: false,
        identity: null,
        keychainPath: null,
        reason: `failed to generate self-signed certificate: ${keygen.detail}`,
      };
    }
    const p12 = await runSecurityCommand(
      openssl,
      [
        'pkcs12',
        '-export',
        '-out',
        p12Path,
        '-inkey',
        keyPath,
        '-in',
        certPath,
        '-passout',
        `pass:${p12Password}`,
      ],
      { runner, env: envWith, timeoutMs: options.signTimeoutMs },
    );
    if (!p12.ok) {
      return {
        available: false,
        identity: null,
        keychainPath: null,
        reason: `failed to package signing identity: ${p12.detail}`,
      };
    }
    const imported = await runSecurityCommand(
      '/usr/bin/security',
      [
        'import',
        p12Path,
        '-k',
        keychainPath,
        '-P',
        p12Password,
        '-T',
        '/usr/bin/codesign',
      ],
      { runner, env: envWith, timeoutMs: options.signTimeoutMs },
    );
    if (!imported.ok) {
      return {
        available: false,
        identity: null,
        keychainPath: null,
        reason: `failed to import signing identity: ${imported.detail}`,
      };
    }
    const partition = await runSecurityCommand(
      '/usr/bin/security',
      [
        'set-key-partition-list',
        '-S',
        'apple-tool:,apple:,codesign:',
        '-s',
        '-k',
        password,
        keychainPath,
      ],
      { runner, env: envWith, timeoutMs: options.signTimeoutMs },
    );
    if (!partition.ok) {
      return {
        available: false,
        identity: null,
        keychainPath: null,
        reason: `failed to authorize signing key: ${partition.detail}`,
      };
    }

    const createdHash = await findExisting();
    if (!createdHash) {
      return {
        available: false,
        identity: null,
        keychainPath: null,
        reason: `local signing identity "${identityName}" was created but could not be found`,
      };
    }
    await ensureKeychainInUserSearchList(keychainPath, { runner, env: envWith, timeoutMs: options.signTimeoutMs });
    return { available: true, identity: identityName, signingHash: createdHash, keychainPath, created: true };
  } catch (error) {
    return {
      available: false,
      identity: null,
      keychainPath: null,
      reason: errorMessage(error),
    };
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup failures.
    }
  }
}

/**
 * Signs the helper (`.app` bundle or standalone binary) with the stable local identity
 * if available, otherwise falls back to an ad-hoc signature. Never throws; returns
 * diagnostic status instead.
 */
export async function signMacOSHelperBinary(
  targetPath: string,
  options: MacOSHelperEnsureOptions = {},
): Promise<MacOSSigningResult> {
  const platform = options.platform ?? osPlatform();
  if (platform !== 'darwin') {
    return {
      signed: false,
      adHoc: false,
      identity: null,
      signatureStatus: 'not signed (non-macOS host)',
      reason: 'macOS code signing is only available on macOS',
    };
  }
  const exists = options.existsSync ?? fsExistsSync;
  if (!exists(targetPath)) {
    return {
      signed: false,
      adHoc: false,
      identity: null,
      signatureStatus: 'binary missing',
      reason: `helper binary does not exist: ${targetPath}`,
    };
  }
  const runner = options.runner ?? defaultComputerProcessRunner;
  const env = options.env ?? process.env;
  let isBundle = targetPath.endsWith('.app');
  if (!isBundle) {
    try {
      isBundle = statSync(targetPath).isDirectory();
    } catch {
      isBundle = false;
    }
  }

  // Sign a sibling temporary copy and atomically replace the destination so a
  // running helper is never modified in place (codesign --force on a live binary can
  // invalidate its code pages / fail).
  const suffix = `.signing-${process.pid}-${randomBytes(6).toString('hex')}`;
  const tempPath = isBundle ? `${targetPath}${suffix}.app` : `${targetPath}${suffix}`;
  let tempExists = false;
  const cleanupTemp = (): void => {
    if (!tempExists) return;
    try {
      rmSync(tempPath, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup failures.
    }
    tempExists = false;
  };
  try {
    if (isBundle) {
      cpSync(targetPath, tempPath, { recursive: true });
    } else {
      copyFileSync(targetPath, tempPath);
    }
    tempExists = true;
    if (!isBundle) {
      try {
        chmodSync(tempPath, 0o755);
      } catch {
        // Best effort.
      }
    }

    let stableReason: string | undefined;
    let stableIdentity: MacOSSigningIdentityResult;
    if (
      options.createSigningIdentity === false &&
      !options.preferredIdentity &&
      !env[MACOS_SIGNING_IDENTITY_ENV]
    ) {
      stableIdentity = await ensureStableSigningIdentity({
        ...options,
        createSigningIdentity: false,
      });
    } else {
      stableIdentity = await ensureStableSigningIdentity(options);
    }

    let result: MacOSSigningResult | null = null;
    if (stableIdentity.available && stableIdentity.identity) {
      const signArgs = [
        '--force',
        ...(isBundle ? ['--deep'] : []),
        '--sign',
        stableIdentity.signingHash || stableIdentity.identity,
        '--identifier',
        MACOS_HELPER_CODE_IDENTIFIER,
        ...(stableIdentity.keychainPath ? ['--keychain', stableIdentity.keychainPath] : []),
        tempPath,
      ];
      const signed = await runSecurityCommand('/usr/bin/codesign', signArgs, {
        runner,
        env,
        timeoutMs: options.signTimeoutMs,
      });
      if (signed.ok) {
        const verified = await verifyMacOSHelperSignature(tempPath, options);
        if (verified) {
          const status = await readMacOSHelperSignatureStatus(tempPath, options);
          result = {
            signed: true,
            adHoc: false,
            identity: stableIdentity.identity,
            signatureStatus: status.status,
          };
        } else {
          stableReason = 'codesign succeeded but verification failed';
        }
      } else {
        stableReason = `codesign with local identity failed: ${signed.detail}`;
      }
    } else {
      stableReason = stableIdentity.reason ?? 'stable signing identity unavailable';
    }

    if (!result && options.adHocFallback === false) {
      const status = await readMacOSHelperSignatureStatus(tempPath, options);
      cleanupTemp();
      return {
        signed: status.signed,
        adHoc: /Signature=adhoc/.test(status.status),
        identity: null,
        signatureStatus: status.status,
        ...(stableReason ? { reason: stableReason } : {}),
      };
    }

    if (!result) {
      const adHocArgs = [
        '--force',
        ...(isBundle ? ['--deep'] : []),
        '--sign',
        '-',
        '--identifier',
        MACOS_HELPER_CODE_IDENTIFIER,
        tempPath,
      ];
      const adHoc = await runSecurityCommand('/usr/bin/codesign', adHocArgs, {
        runner,
        env,
        timeoutMs: options.signTimeoutMs,
      });
      if (!adHoc.ok) {
        cleanupTemp();
        return {
          signed: false,
          adHoc: true,
          identity: null,
          signatureStatus: adHoc.detail || 'ad-hoc signing failed',
          reason: stableReason ?? 'ad-hoc signing failed',
        };
      }
      const verified = await verifyMacOSHelperSignature(tempPath, options);
      if (!verified) {
        cleanupTemp();
        return {
          signed: false,
          adHoc: true,
          identity: null,
          signatureStatus: 'ad-hoc signature verification failed',
          reason: stableReason ?? 'ad-hoc signature verification failed',
        };
      }
      const status = await readMacOSHelperSignatureStatus(tempPath, options);
      result = {
        signed: true,
        adHoc: true,
        identity: null,
        signatureStatus: status.status,
        reason: `${stableReason ?? 'stable signing identity unavailable'}; fell back to ad-hoc signature (TCC permissions may reset after rebuilds)`,
      };
    }

    try {
      if (isBundle) {
        const backupPath = `${targetPath}.backup-${process.pid}-${randomBytes(4).toString('hex')}`;
        let movedOld = false;
        try {
          if (exists(targetPath)) {
            renameSync(targetPath, backupPath);
            movedOld = true;
          }
          renameSync(tempPath, targetPath);
          tempExists = false;
          if (movedOld) {
            try {
              rmSync(backupPath, { recursive: true, force: true });
            } catch {
              // Best effort cleanup of backup bundle.
            }
          }
        } catch (swapError) {
          if (movedOld && !exists(targetPath) && exists(backupPath)) {
            try {
              renameSync(backupPath, targetPath);
            } catch {
              // Ignore rollback failure.
            }
          }
          throw swapError;
        }
      } else {
        chmodSync(tempPath, 0o755);
        renameSync(tempPath, targetPath);
        tempExists = false;
      }
    } catch (error) {
      cleanupTemp();
      return {
        signed: false,
        adHoc: result.adHoc,
        identity: result.identity,
        signatureStatus: 'failed to install signed binary',
        reason: `failed to atomically replace helper binary: ${errorMessage(error)}`,
      };
    }
    return result;
  } catch (error) {
    cleanupTemp();
    return {
      signed: false,
      adHoc: false,
      identity: null,
      signatureStatus: 'signing failed',
      reason: errorMessage(error),
    };
  }
}

export interface MacOSHelperProbeResult extends ComputerHelperDiagnostic {
  sourceDir?: string;
  binaryPath?: string;
  appBundlePath?: string;
}

export async function probeMacOSComputerHelper(
  options: MacOSHelperProbeOptions = {},
): Promise<MacOSHelperProbeResult> {
  const platform = options.platform ?? osPlatform();
  if (platform !== 'darwin') {
    return {
      available: false,
      compiled: false,
      signed: false,
      path: null,
      reason: 'macOS computer helper is only available on macOS',
    };
  }
  const paths = resolveMacOSHelperPaths(options);
  const exists = options.existsSync ?? fsExistsSync;
  const readFile =
    options.readFileSync ??
    ((path: string, encoding: BufferEncoding) => fsReadFileSync(path, encoding));
  let sourceHash: string | null = null;
  let sourceError: string | undefined;
  if (exists(paths.sourceDir)) {
    try {
      sourceHash = hashSourceDirectory(paths.sourceDir, options);
    } catch (error) {
      sourceError = errorMessage(error);
    }
  } else {
    sourceError = `native helper sources not found at ${paths.sourceDir}`;
  }
  const binaryExists = exists(paths.binaryPath);
  if (!binaryExists) {
    return {
      available: false,
      compiled: false,
      signed: false,
      path: paths.binaryPath,
      binaryPath: paths.binaryPath,
      ...(paths.isAppBundle ? { appBundlePath: paths.appBundlePath } : {}),
      sourceDir: paths.sourceDir,
      reason: sourceError ?? 'helper binary has not been compiled yet',
    };
  }
  let hashMatches = false;
  if (sourceHash && exists(paths.hashPath)) {
    try {
      hashMatches = readFile(paths.hashPath, 'utf8').trim() === sourceHash;
    } catch {
      hashMatches = false;
    }
  } else if (!sourceHash && sourceHash === null) {
    hashMatches = false;
  }
  const metadataComplete =
    !paths.isAppBundle || (exists(paths.infoPlistPath) && exists(paths.pkgInfoPath));
  const signatureTarget = paths.isAppBundle ? paths.appBundlePath : paths.binaryPath;
  const signature = await readMacOSHelperSignatureStatus(signatureTarget, options);
  const compiled = hashMatches && metadataComplete;
  const reasons: string[] = [];
  if (!compiled) {
    reasons.push(
      sourceError
        ? sourceError
        : !metadataComplete
          ? 'helper .app bundle metadata (Info.plist / PkgInfo) is incomplete'
          : 'helper binary is stale relative to native/computer-use-macos sources',
    );
  }
  if (!signature.signed) {
    reasons.push('helper binary is not signed');
  } else if (/Signature=adhoc/.test(signature.status)) {
    reasons.push('helper uses an ad-hoc signature; TCC permissions may reset after rebuilds');
  }
  return {
    available: true,
    compiled,
    signed: signature.signed,
    path: paths.binaryPath,
    binaryPath: paths.binaryPath,
    ...(paths.isAppBundle ? { appBundlePath: paths.appBundlePath } : {}),
    sourceDir: paths.sourceDir,
    signatureStatus: signature.status,
    ...(reasons.length > 0 ? { reason: reasons.join('; ') } : {}),
  };
}

function parseMacOSPermissionStatusValue(
  raw: unknown,
): 'granted' | 'not-granted' | 'unsupported' | 'unknown' {
  if (typeof raw === 'boolean') return raw ? 'granted' : 'not-granted';
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (lower === 'granted' || lower === 'true' || lower === 'authorized' || lower === 'yes') {
      return 'granted';
    }
    if (lower === 'not-granted' || lower === 'denied' || lower === 'false' || lower === 'no') {
      return 'not-granted';
    }
    if (lower === 'unsupported') return 'unsupported';
    return 'unknown';
  }
  if (raw && typeof raw === 'object' && 'status' in raw) {
    return parseMacOSPermissionStatusValue((raw as { status?: unknown }).status);
  }
  return 'unknown';
}

export async function probeMacOSPermissions(
  binaryPath: string,
  options: Pick<MacOSHelperEnsureOptions, 'runner' | 'env'> = {},
): Promise<{
  accessibility: ComputerPermissionState;
  screenshots: ComputerPermissionState;
} | null> {
  const runner = options.runner ?? defaultComputerProcessRunner;
  try {
    const result = await runner({
      program: binaryPath,
      args: ['--permission-status'],
      env: options.env,
      timeoutMs: 8_000,
    });
    if (result.timedOut || result.code !== 0) return null;
    const trimmed = result.stdout.trim();
    if (!trimmed) return null;
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const accessRaw = record.accessibility ?? record.accessibilityPermission;
    const screensRaw =
      record.screenshots ??
      record.screenRecording ??
      record.screenCapture ??
      record.screenRecordingPermission;
    return {
      accessibility: {
        id: 'accessibility',
        status: parseMacOSPermissionStatusValue(accessRaw),
        ...(accessRaw &&
        typeof accessRaw === 'object' &&
        typeof (accessRaw as { detail?: unknown }).detail === 'string'
          ? { detail: (accessRaw as { detail: string }).detail }
          : {}),
      },
      screenshots: {
        id: 'screenshots',
        status: parseMacOSPermissionStatusValue(screensRaw),
        ...(screensRaw &&
        typeof screensRaw === 'object' &&
        typeof (screensRaw as { detail?: unknown }).detail === 'string'
          ? { detail: (screensRaw as { detail: string }).detail }
          : {}),
      },
    };
  } catch {
    return null;
  }
}

export interface MaybePromptMacOSPermissionOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  binaryPath?: string;
  homeDir?: string;
  locale?: string;
  cooldownMs?: number;
  now?: () => number;
  existsSync?: (path: string) => boolean;
  spawnFn?: typeof spawn;
}

let lastMacOSPermissionPromptAt = 0;

export function resetMacOSPermissionPromptCooldown(): void {
  lastMacOSPermissionPromptAt = 0;
}

function isPermissionPromptDisabled(env: NodeJS.ProcessEnv | undefined): boolean {
  const raw = (env ?? process.env)[MACOS_NO_PERMISSION_PROMPT_ENV]?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

export function buildMacOSPermissionsArgs(options: {
  permission?: ComputerPermissionId;
  locale?: string;
} = {}): string[] {
  const args = ['--permissions'];
  if (options.permission) {
    args.push('--permission', options.permission);
  }
  if (options.locale?.trim()) {
    args.push('--locale', options.locale.trim());
  }
  return args;
}

/**
 * Best-effort opens the macOS `Happy Next Computer Use` permissions window with
 * process-wide cooldown (default 60s) and `HAPPY_COMPUTER_NO_PERMISSION_PROMPT=1` opt-out.
 * Never throws or blocks the caller's error path.
 */
export async function maybePromptForMissingPermission(
  permission?: ComputerPermissionId,
  options: MaybePromptMacOSPermissionOptions = {},
): Promise<boolean> {
  try {
    const platform = options.platform ?? osPlatform();
    if (platform !== 'darwin') return false;
    const env = options.env ?? process.env;
    if (isPermissionPromptDisabled(env)) return false;

    const now = (options.now ?? (() => Date.now()))();
    const cooldownMs = Math.max(0, options.cooldownMs ?? MACOS_PERMISSION_PROMPT_COOLDOWN_MS);
    if (lastMacOSPermissionPromptAt > 0 && now - lastMacOSPermissionPromptAt < cooldownMs) {
      return false;
    }

    const binaryPath =
      options.binaryPath ??
      resolveMacOSHelperPaths({ homeDir: options.homeDir, env }).binaryPath;
    const exists = options.existsSync ?? fsExistsSync;
    if (!binaryPath || !exists(binaryPath)) {
      return false;
    }

    lastMacOSPermissionPromptAt = now;
    const spawnImpl = options.spawnFn ?? spawn;
    const args = buildMacOSPermissionsArgs({ permission, locale: options.locale });
    const child = spawnImpl(binaryPath, args, {
      env,
      stdio: 'ignore',
      detached: true,
    });
    child.on?.('error', () => {});
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

export function buildMacOSStreamArgs(
  target: { kind: 'display'; displayId?: string } | { kind: 'window'; windowId?: string },
  quality: { maxSize: number; maxFps: number; bitRateBps: number },
): string[] {
  const args = ['--stream', '--target-kind', target.kind];
  if (target.kind === 'display' && target.displayId) {
    args.push('--display-id', target.displayId);
  }
  if (target.kind === 'window' && target.windowId) {
    args.push('--window-id', target.windowId);
  }
  args.push(
    '--max-size',
    String(quality.maxSize),
    '--fps',
    String(quality.maxFps),
    '--bitrate',
    String(quality.bitRateBps),
  );
  return args;
}

export function isMacOS13OrNewer(): boolean {
  if (osPlatform() !== 'darwin') return false;
  const major = Number.parseInt(os.release?.().split('.')[0] ?? '', 10);
  return Number.isFinite(major) ? major >= 22 : false;
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
import { release as osRelease } from 'node:os';
const os = { release: osRelease };

function osReleasePlatform(): NodeJS.Platform {
  return osPlatform();
}

export interface MacOSComputerProviderOptions extends MacOSHelperEnsureOptions {
  providerName?: string;
  providerVersion?: string;
  requestTimeoutMs?: number;
  idleTimeoutMs?: number;
  connectTimeoutMs?: number;
  tokenEnvName?: string;
  autoSign?: boolean;
  spawnFn?: typeof spawn;
  now?: () => number;
  /** Disable or intercept automatic permission-window prompts on `permission_denied` (useful in tests). */
  autoPromptPermissions?: boolean;
  onMissingPermission?: (permission?: ComputerPermissionId) => void | Promise<void>;
}

interface PendingNativeCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class MacOSComputerProvider extends NativeBridgeProvider {
  private readonly ensureOptions: MacOSHelperEnsureOptions;
  private readonly providerOptions: MacOSComputerProviderOptions;
  private readonly requestTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly spawnFn: typeof spawn;
  private child: ChildProcess | null = null;
  private socket: net.Socket | null = null;
  private socketPath: string | null = null;
  private socketDirectory: string | null = null;
  private helperToken: string | null = null;
  private lineBuffer = '';
  private stderrTail = '';
  private readonly pending = new Map<number, PendingNativeCall>();
  private startPromise: Promise<void> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  private generation = 0;

  constructor(options: MacOSComputerProviderOptions = {}) {
    const env = options.env ?? process.env;
    const platform = options.platform ?? osPlatform();
    const hostPlatform = toComputerHostPlatform(platform);
    super({
      platform: hostPlatform,
      provider: options.providerName ?? MACOS_HELPER_BINARY_NAME,
      providerVersion: options.providerVersion ?? '1.0.0',
      token: randomBytes(32).toString('hex'),
      captureEngine: 'screenCaptureKit',
      defaultSupports: defaultCapabilitiesForPlatform(hostPlatform),
      now: options.now,
      transport: (envelope) => this.sendEnvelope(envelope),
    });
    this.ensureOptions = options;
    this.providerOptions = options;
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.idleTimeoutMs = Math.max(0, options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
    this.connectTimeoutMs = Math.max(100, options.connectTimeoutMs ?? HELPER_CONNECT_TIMEOUT_MS);
    this.spawnFn = options.spawnFn ?? spawn;
    void env;
  }

  private async ensureHelperBinary(): Promise<string> {
    if (this.providerOptions.binaryPath && fsExistsSync(this.providerOptions.binaryPath)) {
      return this.providerOptions.binaryPath;
    }
    return await ensureMacOSComputerBinary({
      ...this.ensureOptions,
      sign: this.providerOptions.autoSign !== false && this.ensureOptions.sign !== false,
    });
  }

  private async sendEnvelope(envelope: NativeRequestEnvelope): Promise<unknown> {
    if (this.disposed) {
      throw new ComputerError('provider_unavailable', 'macOS computer provider has been disposed');
    }
    await this.ensureSocketStarted();
    this.clearIdleTimer();
    const socket = this.socket;
    if (!socket || socket.destroyed) {
      throw new ComputerError('accessibility_error', 'macOS helper socket is not connected');
    }
    const id = envelope.id;
    const line = `${JSON.stringify(envelope)}\n`;
    const response = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.restartAfterFailure(
          new ComputerError('action_timeout', `macOS helper request "${envelope.method}" timed out`),
        );
        reject(
          new ComputerError('action_timeout', `macOS helper request "${envelope.method}" timed out`),
        );
      }, this.requestTimeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        socket.write(line, (error) => {
          if (!error) return;
          const pending = this.pending.get(id);
          if (!pending) return;
          clearTimeout(pending.timer);
          this.pending.delete(id);
          const wrapped = mapNativeError(errorMessage(error));
          this.restartAfterFailure(wrapped);
          pending.reject(wrapped);
        });
      } catch (error) {
        const pending = this.pending.get(id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pending.delete(id);
        }
        const wrapped = mapNativeError(errorMessage(error));
        this.restartAfterFailure(wrapped);
        reject(wrapped);
      }
    });
    this.maybeNotifyMissingPermissionFromResponse(response);
    return response;
  }

  private maybeNotifyMissingPermissionFromResponse(raw: unknown): void {
    if (this.providerOptions.autoPromptPermissions === false) return;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const record = raw as Record<string, unknown>;
    if (record.ok !== false) return;
    const mapped = mapNativeError(record.error ?? 'native provider error');
    if (mapped.code !== 'permission_denied') return;
    const missingPermission: ComputerPermissionId | undefined =
      /screen\s*recording|screen\s*capture|screenshot/i.test(mapped.message)
        ? 'screenshots'
        : /accessibility|ax\b/i.test(mapped.message)
          ? 'accessibility'
          : undefined;
    try {
      if (this.providerOptions.onMissingPermission) {
        void Promise.resolve(this.providerOptions.onMissingPermission(missingPermission)).catch(
          () => {},
        );
      } else {
        void maybePromptForMissingPermission(missingPermission, {
          platform: this.ensureOptions.platform,
          env: this.ensureOptions.env,
          binaryPath: this.providerOptions.binaryPath ?? this.getHelperPaths().binaryPath,
          homeDir: this.ensureOptions.homeDir,
          now: this.providerOptions.now,
          existsSync: this.ensureOptions.existsSync,
          spawnFn: this.spawnFn,
        });
      }
    } catch {
      // Never block or override the original permission_denied error.
    }
  }

  private async ensureSocketStarted(): Promise<void> {
    if (this.socket && !this.socket.destroyed) {
      return;
    }
    if (this.startPromise) {
      return await this.startPromise;
    }
    const promise = this.startHelperProcess().finally(() => {
      if (this.startPromise === promise) {
        this.startPromise = null;
      }
    });
    this.startPromise = promise;
    return await promise;
  }

  private async startHelperProcess(): Promise<void> {
    const platform = this.ensureOptions.platform ?? osPlatform();
    if (platform !== 'darwin') {
      throw new ComputerError(
        'provider_unavailable',
        'macOS computer provider requires macOS (`happy-computer-macos` helper).',
      );
    }
    const binaryPath = await this.ensureHelperBinary();
    if (!fsExistsSync(binaryPath)) {
      throw new ComputerError(
        'provider_unavailable',
        `macOS computer helper binary was not found at ${binaryPath}.`,
      );
    }
    const gen = ++this.generation;
    // macOS caps Unix socket paths at 104 bytes; keep this under /tmp.
    const socketDirectory = mkdtempSync(join('/tmp', 'happy-computer-'));
    try {
      chmodSync(socketDirectory, 0o700);
    } catch {
      // Best effort.
    }
    const socketPath = join(socketDirectory, 'control.sock');
    // Reuse the same 32-byte token that the base provider embeds in requests.
    const token = this.helperToken ?? this.token ?? randomBytes(32).toString('hex');
    this.helperToken = token;
    const tokenEnvName = this.providerOptions.tokenEnvName ?? MACOS_TOKEN_ENV_NAME;
    const env = {
      ...(this.ensureOptions.env ?? process.env),
      [tokenEnvName]: token,
    };
    let child: ChildProcess;
    try {
      child = this.spawnFn(
        binaryPath,
        ['--socket', socketPath, '--token-env', tokenEnvName],
        {
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
        },
      );
    } catch (error) {
      rmSync(socketDirectory, { recursive: true, force: true });
      throw new ComputerError(
        'provider_unavailable',
        `Failed to spawn macOS computer helper: ${errorMessage(error)}`,
      );
    }
    this.child = child;
    this.socketDirectory = socketDirectory;
    this.socketPath = socketPath;
    this.stderrTail = '';
    child.stdout?.on('data', () => {});
    child.stderr?.on('data', (chunk: Buffer | string) => {
      this.stderrTail = `${this.stderrTail}${chunk.toString()}`.slice(-MAX_CAPTURED_STDERR_BYTES);
    });
    child.once('error', (error) => {
      if (this.generation !== gen) return;
      this.handleTransportFailure(
        new ComputerError(
          'provider_unavailable',
          `macOS computer helper error: ${errorMessage(error)}`,
        ),
      );
    });
    child.once('exit', (code, signal) => {
      if (this.generation !== gen) return;
      const detail = this.stderrTail.trim();
      const reason = `macOS computer helper exited (${signal ? `signal ${signal}` : `code ${String(code)}`})${detail ? `: ${detail}` : ''}`;
      this.handleTransportFailure(new ComputerError('provider_unavailable', reason));
    });

    let socket: net.Socket;
    try {
      socket = await this.connectSocketWithRetry(socketPath, child, this.connectTimeoutMs);
    } catch (error) {
      this.killChild(child);
      rmSync(socketDirectory, { recursive: true, force: true });
      this.child = null;
      this.socketDirectory = null;
      this.socketPath = null;
      throw mapNativeError(errorMessage(error));
    }
    if (gen !== this.generation || this.disposed) {
      try {
        socket.destroy();
      } catch {
        // Ignore.
      }
      this.killChild(child);
      rmSync(socketDirectory, { recursive: true, force: true });
      return;
    }
    try {
      chmodSync(socketPath, 0o600);
    } catch {
      // Helper owns the socket mode; best effort enforcement.
    }
    socket.setEncoding('utf8');
    this.socket = socket;
    this.lineBuffer = '';
    socket.on('data', (chunk: string) => this.handleSocketData(socket, chunk));
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.handleTransportFailure(
        new ComputerError('provider_unavailable', 'macOS helper control socket closed'),
      );
    });
    socket.on('error', (error) => {
      if (this.socket !== socket) return;
      this.handleTransportFailure(mapNativeError(errorMessage(error)));
    });
  }

  private connectSocketWithRetry(
    socketPath: string,
    child: ChildProcess,
    timeoutMs: number,
  ): Promise<net.Socket> {
    const deadline = Date.now() + timeoutMs;
    return new Promise<net.Socket>((resolvePromise, rejectPromise) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      const cleanupChild = (): void => {
        child.off('exit', onExit);
        child.off('error', onError);
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanupChild();
        if (timer) clearTimeout(timer);
        rejectPromise(error);
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        const detail = this.stderrTail.trim();
        fail(
          new Error(
            `macOS computer helper exited before opening its socket (${signal ? `signal ${signal}` : `code ${String(code)}`})${detail ? `: ${detail}` : ''}`,
          ),
        );
      };
      const onError = (error: Error): void => {
        fail(new Error(`Failed to start macOS computer helper: ${error.message}`));
      };
      child.once('exit', onExit);
      child.once('error', onError);

      const attempt = (): void => {
        if (settled) return;
        if (Date.now() >= deadline) {
          fail(new Error('macOS computer helper did not open its socket in time'));
          return;
        }
        const socket = net.createConnection(socketPath);
        const onConnectError = (): void => {
          socket.destroy();
          if (settled) return;
          timer = setTimeout(attempt, 80);
          timer.unref?.();
        };
        socket.once('error', onConnectError);
        socket.once('connect', () => {
          if (settled) {
            socket.destroy();
            return;
          }
          settled = true;
          cleanupChild();
          if (timer) clearTimeout(timer);
          socket.off('error', onConnectError);
          resolvePromise(socket);
        });
      };
      attempt();
    });
  }

  private handleSocketData(socket: net.Socket, chunk: string): void {
    if (this.socket !== socket) return;
    this.lineBuffer += chunk;
    if (this.lineBuffer.length > MAX_HELPER_RESPONSE_CHARS) {
      this.lineBuffer = '';
      this.restartAfterFailure(
        new ComputerError(
          'accessibility_error',
          'macOS helper response exceeded the maximum buffer size',
        ),
      );
      return;
    }
    for (;;) {
      const newline = this.lineBuffer.indexOf('\n');
      if (newline === -1) break;
      const line = this.lineBuffer.slice(0, newline).replace(/\r$/, '');
      this.lineBuffer = this.lineBuffer.slice(newline + 1);
      if (!line.trim()) continue;
      this.handleResponseLine(line);
    }
  }

  private handleResponseLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Helpers may log non-JSON noise; ignore.
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const record = parsed as Record<string, unknown>;
    if (record.ready === true && record.id === undefined && record.requestId === undefined) {
      return;
    }
    const idCandidate = record.id ?? record.requestId;
    let pending: PendingNativeCall | undefined;
    let pendingId: number | undefined;
    if (typeof idCandidate === 'number') {
      pending = this.pending.get(idCandidate);
      pendingId = idCandidate;
    } else if (this.pending.size === 1) {
      const entry = this.pending.entries().next().value as [number, PendingNativeCall] | undefined;
      if (entry) {
        pendingId = entry[0];
        pending = entry[1];
      }
    }
    if (!pending || pendingId === undefined) {
      return;
    }
    clearTimeout(pending.timer);
    this.pending.delete(pendingId);
    pending.resolve(record);
    if (this.pending.size === 0) {
      this.scheduleIdleCleanup();
    }
  }

  private scheduleIdleCleanup(): void {
    this.clearIdleTimer();
    if (this.idleTimeoutMs <= 0 || this.disposed) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size === 0) {
        this.shutdownHelper('idle_timeout');
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private handleTransportFailure(error: ComputerError): void {
    this.generation++;
    const pending = Array.from(this.pending.values());
    this.pending.clear();
    for (const call of pending) {
      clearTimeout(call.timer);
      call.reject(error);
    }
    this.cleanupSocketAndChild();
  }

  private restartAfterFailure(error: ComputerError): void {
    // Reject all other in-flight requests so they can retry on a fresh helper.
    const pending = Array.from(this.pending.values());
    this.pending.clear();
    for (const call of pending) {
      clearTimeout(call.timer);
      call.reject(error);
    }
    this.shutdownHelper('failure');
  }

  private shutdownHelper(reason: string): void {
    this.generation++;
    this.clearIdleTimer();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        if (!socket.destroyed) {
          const id = this.allocateRequestId();
          socket.write(
            `${JSON.stringify({ id, method: 'terminate', params: {}, token: this.helperToken })}\n`,
            () => {
              try {
                socket.end();
              } catch {
                // Ignore.
              }
            },
          );
        }
      } catch {
        // Ignore.
      }
      setTimeout(() => {
        try {
          if (!socket.destroyed) socket.destroy();
        } catch {
          // Ignore.
        }
      }, 50).unref?.();
    }
    this.cleanupSocketAndChild();
    void reason;
  }

  private cleanupSocketAndChild(): void {
    const child = this.child;
    this.child = null;
    if (child) {
      this.killChild(child);
    }
    const dir = this.socketDirectory;
    this.socketDirectory = null;
    this.socketPath = null;
    this.lineBuffer = '';
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failures.
      }
    }
  }

  private killChild(child: ChildProcess): void {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore.
    }
    const killer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore.
        }
      }
    }, 1_000);
    killer.unref?.();
    child.once('exit', () => clearTimeout(killer));
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.clearIdleTimer();
    const error = new ComputerError('provider_unavailable', 'macOS computer provider disposed');
    const pending = Array.from(this.pending.values());
    this.pending.clear();
    for (const call of pending) {
      clearTimeout(call.timer);
      call.reject(error);
    }
    this.shutdownHelper('dispose');
  }

  async openPermissions(options: {
    permission?: ComputerPermissionId;
    locale?: string;
  } = {}): Promise<ComputerPermissionsResponse> {
    const platform = this.ensureOptions.platform ?? osPlatform();
    if (platform !== 'darwin') {
      return {
        platform: toComputerHostPlatform(platform),
        opened: false,
        alreadyGranted: false,
        supported: false,
        message: 'Happy Next Computer Use permissions window is only available on macOS.',
      };
    }

    const binaryPath = await this.ensureHelperBinary();
    const probed = await probeMacOSPermissions(binaryPath, {
      runner: this.ensureOptions.runner,
      env: this.ensureOptions.env,
    });
    const permissions = probed ?? {
      accessibility: { id: 'accessibility' as const, status: 'unknown' as const },
      screenshots: { id: 'screenshots' as const, status: 'unknown' as const },
    };

    const alreadyGranted =
      options.permission === 'accessibility'
        ? permissions.accessibility.status === 'granted'
        : options.permission === 'screenshots'
          ? permissions.screenshots.status === 'granted'
          : permissions.accessibility.status === 'granted' &&
            permissions.screenshots.status === 'granted';

    const args = buildMacOSPermissionsArgs({
      permission: options.permission,
      locale: options.locale,
    });
    const child = this.spawnFn(binaryPath, args, {
      env: this.ensureOptions.env ?? process.env,
      stdio: 'ignore',
      detached: true,
    });
    child.on?.('error', () => {});
    child.unref?.();

    return {
      platform: 'darwin',
      opened: true,
      alreadyGranted,
      supported: true,
      message: 'Opened Happy Next Computer Use permissions window on this Mac.',
      permissions,
    };
  }

  async probeHelper(): Promise<MacOSHelperProbeResult> {
    return await probeMacOSComputerHelper(this.ensureOptions);
  }

  /** Ensures the compiled/signed helper binary exists and returns its path. */
  async ensureBinary(): Promise<string> {
    return await this.ensureHelperBinary();
  }

  getHelperPaths(): MacOSHelperPaths {
    return resolveMacOSHelperPaths(this.ensureOptions);
  }
}

export function createMacOSComputerProvider(
  options: MacOSComputerProviderOptions = {},
): MacOSComputerProvider {
  return new MacOSComputerProvider(options);
}

// Silence unused-field warnings for helper functions kept for diagnostics/tests.
export const __macosProviderInternals = {
  osReleasePlatform,
};
