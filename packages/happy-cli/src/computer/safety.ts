import type { ComputerAppInfo } from 'happy-wire';
import { ComputerSafetyError } from './errors';

export { ComputerSafetyError } from './errors';

// ─── Blocked sensitive apps ───────────────────────────────────

export const BLOCKED_APPS_ENV_VAR = 'HAPPY_COMPUTER_BLOCKED_APPS';

/**
 * Sensitive apps (password managers, keychain/login surfaces) that computer use refuses to
 * control unless explicitly configured otherwise. Entries may be app names, bundle IDs, or
 * `pid:<n>` selectors. Matching is case-insensitive and ignores spacing/punctuation and `.app`.
 */
export const DEFAULT_BLOCKED_APPS: readonly string[] = [
  '1Password',
  '1Password 7',
  '1Password 8',
  'Keychain Access',
  'Keychain',
  'iCloud Keychain',
  'Bitwarden',
  'KeePassXC',
  'KeePass',
  'LastPass',
  'Dashlane',
  'Enpass',
  'NordPass',
  'Proton Pass',
  'Login',
  'Login (macOS)',
  'loginwindow',
  'Passwords',
  'macOS Passwords',
  'Passwords.app',
  'Keeper',
  'RoboForm',
  // Bundle IDs
  'com.1password.1password',
  'com.1password.1password7',
  'com.agilebits.onepassword7',
  'com.agilebits.onepassword',
  'com.apple.keychainaccess',
  'com.apple.Passwords',
  'com.apple.loginwindow',
  'com.bitwarden.desktop',
  'org.keepassxc.keepassxc',
  'com.lastpass.LastPass',
  'com.lastpass.lastpass',
  'com.dashlane.dashlane',
  'com.dashlane.Dashlane',
  'com.enpass.Enpass',
  'com.enpass.enpass',
  'com.nordpass.NordPass',
  'com.nordpass.nordpass',
  'me.proton.pass',
  'ch.protonmail.pass',
  'com.keepersecurity.passwordmanager',
];

/** Alias for callers that refer to the default list as bundle IDs/names. */
export const DEFAULT_BLOCKED_APP_BUNDLE_IDS: readonly string[] = DEFAULT_BLOCKED_APPS;

export type ComputerBlockedAppsEnv =
  | string
  | Readonly<Record<string, string | undefined>>
  | null
  | undefined;

export type ComputerAppInfoLike = Partial<
  Pick<ComputerAppInfo, 'name' | 'bundleId' | 'pid'>
> & {
  selector?: string | null;
};

export type ComputerAppSelector = string | ComputerAppInfoLike | null | undefined;

function looksLikeEnv(value: unknown): value is Record<string, string | undefined> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (BLOCKED_APPS_ENV_VAR in record) {
    return true;
  }
  return !('name' in record || 'bundleId' in record || 'pid' in record || 'selector' in record);
}

/**
 * Parses extra blocked-app entries from `HAPPY_COMPUTER_BLOCKED_APPS`.
 * Accepts a raw string, an env object, or defaults to `process.env`.
 * Entries may be separated by commas or newlines.
 */
export function parseBlockedApps(env?: ComputerBlockedAppsEnv): string[] {
  let raw: string | undefined;
  if (typeof env === 'string') {
    raw = env;
  } else if (env && typeof env === 'object') {
    raw = env[BLOCKED_APPS_ENV_VAR];
  } else if (typeof process !== 'undefined') {
    raw = process.env?.[BLOCKED_APPS_ENV_VAR];
  }
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const part of raw.split(/[,\r\n]+/)) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    const key = matchKey(trimmed);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    entries.push(trimmed);
  }
  return entries;
}

/** Returns the effective blocked-app list: defaults plus `HAPPY_COMPUTER_BLOCKED_APPS`. */
export function getBlockedApps(env?: ComputerBlockedAppsEnv): string[] {
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const candidate of [...DEFAULT_BLOCKED_APPS, ...parseBlockedApps(env)]) {
    const key = matchKey(candidate);
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    entries.push(candidate);
  }
  return entries;
}

function normalizeAppToken(value: string): string {
  return value
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\.app$/i, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function compactAppToken(value: string): string {
  return normalizeAppToken(value).replace(/[^\p{L}\p{N}]+/gu, '');
}

function matchKey(value: string): string {
  const normalized = normalizeAppToken(value);
  const compact = normalized.replace(/[^\p{L}\p{N}]+/gu, '');
  return compact || normalized;
}

export function parsePidSelector(value: string): number | null {
  const trimmed = value.trim();
  const prefixed = /^pid\s*[:=]?\s*(\d+)$/i.exec(trimmed);
  if (prefixed) {
    return Number(prefixed[1]);
  }
  return /^\d+$/.test(trimmed) ? Number(trimmed) : null;
}

function isBundleIdToken(value: string): boolean {
  const normalized = normalizeAppToken(value);
  return normalized.includes('.') || /^(?:com|org|net|io|me|ch|dev|app|co)\b/i.test(normalized);
}

function appMatchKeys(value: string): string[] {
  const normalized = normalizeAppToken(value);
  const compact = normalized.replace(/[^\p{L}\p{N}]+/gu, '');
  return compact && compact !== normalized ? [compact, normalized] : [normalized];
}

function nameMatchesToken(candidate: string, token: string): boolean {
  const candidateNormalized = normalizeAppToken(candidate);
  const tokenNormalized = normalizeAppToken(token);
  if (candidateNormalized === tokenNormalized) {
    return true;
  }
  const candidateCompact = candidateNormalized.replace(/[^\p{L}\p{N}]+/gu, '');
  const tokenCompact = tokenNormalized.replace(/[^\p{L}\p{N}]+/gu, '');
  if (!candidateCompact || !tokenCompact) {
    return false;
  }
  if (candidateCompact === tokenCompact) {
    return true;
  }
  if (isBundleIdToken(token)) {
    return false;
  }
  // Allow versioned/helper names such as "1Password 7" or "Keychain Access Helper".
  if (
    candidateNormalized.startsWith(`${tokenNormalized} `) ||
    candidateNormalized.startsWith(`${tokenNormalized}(`)
  ) {
    return true;
  }
  return candidateCompact.startsWith(tokenCompact) && /^\d/.test(candidateCompact.slice(tokenCompact.length));
}

function collectCandidates(
  selector: string | undefined,
  appInfo: ComputerAppInfoLike | undefined,
): { names: string[]; bundleIds: string[]; pids: number[] } {
  const names: string[] = [];
  const bundleIds: string[] = [];
  const pids: number[] = [];
  const addIdentifier = (value: string | null | undefined): void => {
    if (typeof value !== 'string') {
      return;
    }
    const trimmed = value.trim();
    if (!trimmed) {
      return;
    }
    const pid = parsePidSelector(trimmed);
    if (pid !== null) {
      pids.push(pid);
      return;
    }
    if (isBundleIdToken(trimmed) && trimmed.includes('.')) {
      bundleIds.push(trimmed);
    }
    names.push(trimmed);
    // A selector may be a bundle ID even without recognizable dots; test it as both.
    bundleIds.push(trimmed);
  };
  addIdentifier(selector);
  addIdentifier(appInfo?.selector);
  addIdentifier(appInfo?.name);
  addIdentifier(appInfo?.bundleId);
  if (typeof appInfo?.pid === 'number' && Number.isFinite(appInfo.pid)) {
    pids.push(appInfo.pid);
  }
  return { names, bundleIds, pids };
}

function isBlockedByEntry(
  entry: string,
  candidates: { names: string[]; bundleIds: string[]; pids: number[] },
): boolean {
  const entryPid = parsePidSelector(entry);
  if (entryPid !== null) {
    return candidates.pids.includes(entryPid);
  }
  if (candidates.pids.length > 0 && /^pid\s*[:=]?\s*\d+$/i.test(entry.trim())) {
    return false;
  }
  const entryKeys = new Set(appMatchKeys(entry));
  const entryIsBundle = isBundleIdToken(entry);
  if (entryIsBundle) {
    for (const bundleId of candidates.bundleIds) {
      const keys = appMatchKeys(bundleId);
      if (keys.some((key) => entryKeys.has(key))) {
        return true;
      }
    }
  }
  for (const name of candidates.names) {
    if (nameMatchesToken(name, entry)) {
      return true;
    }
  }
  if (!entryIsBundle) {
    for (const bundleId of candidates.bundleIds) {
      const normalizedBundle = normalizeAppToken(bundleId);
      if (normalizeAppToken(entry) === normalizedBundle) {
        return true;
      }
    }
  }
  return false;
}

function resolveSelectorArgs(
  selector: ComputerAppSelector,
  appInfoOrEnv?: ComputerAppInfoLike | ComputerBlockedAppsEnv,
  env?: ComputerBlockedAppsEnv,
): {
  selectorString: string | undefined;
  appInfo: ComputerAppInfoLike | undefined;
  env: ComputerBlockedAppsEnv;
} {
  let selectorString: string | undefined;
  let appInfo: ComputerAppInfoLike | undefined;
  let resolvedEnv: ComputerBlockedAppsEnv = env;
  if (typeof selector === 'string') {
    selectorString = selector;
  } else if (selector && typeof selector === 'object') {
    appInfo = selector;
  }
  if (looksLikeEnv(appInfoOrEnv)) {
    resolvedEnv = appInfoOrEnv;
  } else if (appInfoOrEnv && typeof appInfoOrEnv === 'object') {
    appInfo = appInfo ? { ...appInfo, ...appInfoOrEnv } : appInfoOrEnv;
  }
  return { selectorString, appInfo, env: resolvedEnv };
}

/** Returns true when the selector/app metadata refers to a blocked sensitive app. */
export function isBlockedApp(
  selector: ComputerAppSelector,
  appInfoOrEnv?: ComputerAppInfoLike | ComputerBlockedAppsEnv,
  env?: ComputerBlockedAppsEnv,
): boolean {
  const resolved = resolveSelectorArgs(selector, appInfoOrEnv, env);
  const candidates = collectCandidates(resolved.selectorString, resolved.appInfo);
  if (
    candidates.names.length === 0 &&
    candidates.bundleIds.length === 0 &&
    candidates.pids.length === 0
  ) {
    return false;
  }
  return getBlockedApps(resolved.env).some((entry) => isBlockedByEntry(entry, candidates));
}

/** Alias for {@link isBlockedApp}. */
export function isSensitiveApp(
  selector: ComputerAppSelector,
  appInfoOrEnv?: ComputerAppInfoLike | ComputerBlockedAppsEnv,
  env?: ComputerBlockedAppsEnv,
): boolean {
  return isBlockedApp(selector, appInfoOrEnv, env);
}

/**
 * Throws a `ComputerSafetyError` with code `app_blocked` when the app is a blocked sensitive app.
 */
export function assertComputerAppAllowed(
  appInfoOrSelector: ComputerAppSelector,
  envOrAppInfo?: ComputerAppInfoLike | ComputerBlockedAppsEnv,
  env?: ComputerBlockedAppsEnv,
): void {
  const resolved = resolveSelectorArgs(appInfoOrSelector, envOrAppInfo, env);
  if (!isBlockedApp(resolved.selectorString, resolved.appInfo, resolved.env)) {
    return;
  }
  const candidates = collectCandidates(resolved.selectorString, resolved.appInfo);
  const label =
    candidates.names[0] ??
    candidates.bundleIds[0] ??
    (candidates.pids.length > 0 ? `pid:${candidates.pids[0]}` : 'this app');
  throw new ComputerSafetyError(
    'app_blocked',
    `Computer use refuses to control blocked sensitive app "${label}". Remove it from HAPPY_COMPUTER_BLOCKED_APPS / the default blocked app list to allow it.`,
    {
      details: {
        app: resolved.selectorString ?? resolved.appInfo?.name ?? label,
        ...(resolved.appInfo?.bundleId ? { bundleId: resolved.appInfo.bundleId } : {}),
        ...(resolved.appInfo?.pid !== undefined ? { pid: resolved.appInfo.pid } : {}),
      },
    },
  );
}

// ─── Blocked dangerous system shortcuts ───────────────────────

// Design ported from vercel-labs/agent-desktop's per-platform blocked_combo lists (Apache-2.0).
export type ComputerBlockedKeyCombo = {
  modifiers: readonly string[];
  keys: readonly string[];
  effect: string;
};

export type ComputerKeyComboInput = string | readonly string[];

export type ComputerKeyPlatform = NodeJS.Platform | 'mac' | 'macos' | 'osx' | 'win' | 'windows';

export type ComputerShortcutParams = {
  allowSystemShortcut?: boolean;
  key?: string;
  keys?: string | readonly string[];
  combo?: ComputerKeyComboInput;
  platform?: string;
  [key: string]: unknown;
};

export type NormalizedKeyComboParts = {
  platform: NodeJS.Platform;
  modifiers: string[];
  key: string;
  canonical: string;
};

type PlatformKeyRules = {
  modifierAliases: Readonly<Record<string, string>>;
  keyAliases: Readonly<Record<string, string>>;
  canonicalKey?: (key: string) => string;
};

const SHARED_KEY_ALIASES: Readonly<Record<string, string>> = {
  esc: 'escape',
  del: 'delete',
};

const MACOS_RULES: PlatformKeyRules = {
  modifierAliases: {
    cmd: 'cmd',
    command: 'cmd',
    meta: 'cmd',
    super: 'cmd',
    win: 'cmd',
    cmdorctrl: 'cmd',
    commandorcontrol: 'cmd',
    ctrl: 'ctrl',
    control: 'ctrl',
    alt: 'alt',
    option: 'alt',
    opt: 'alt',
    shift: 'shift',
  },
  // The macOS provider sends both names as the same physical Delete key.
  keyAliases: { ...SHARED_KEY_ALIASES, delete: 'backspace' },
};

const WINDOWS_RULES: PlatformKeyRules = {
  modifierAliases: {
    ctrl: 'ctrl',
    control: 'ctrl',
    cmdorctrl: 'ctrl',
    commandorcontrol: 'ctrl',
    meta: 'win',
    super: 'win',
    win: 'win',
    cmd: 'win',
    command: 'win',
    alt: 'alt',
    option: 'alt',
    opt: 'alt',
    shift: 'shift',
  },
  keyAliases: SHARED_KEY_ALIASES,
};

const LINUX_RULES: PlatformKeyRules = {
  modifierAliases: {
    ctrl: 'ctrl',
    control: 'ctrl',
    cmdorctrl: 'ctrl',
    commandorcontrol: 'ctrl',
    // xdotool sends Meta_L, which default XKB layouts put on the Alt modifier.
    meta: 'alt',
    super: 'super',
    win: 'super',
    cmd: 'super',
    command: 'super',
    alt: 'alt',
    option: 'alt',
    opt: 'alt',
    shift: 'shift',
  },
  // X11 names F11 and F12 L1 and L2 too.
  keyAliases: { ...SHARED_KEY_ALIASES, l1: 'f11', l2: 'f12' },
};

/**
 * Default dangerous system shortcuts that computer use refuses unless the caller explicitly
 * passes `allowSystemShortcut: true` / `--allow-system-shortcut`.
 */
export const DEFAULT_BLOCKED_KEY_COMBOS: readonly ComputerBlockedKeyCombo[] = [
  { modifiers: ['cmd', 'ctrl'], keys: ['q'], effect: 'lock the screen' },
  { modifiers: ['cmd', 'shift'], keys: ['q'], effect: 'log out' },
  { modifiers: ['cmd', 'alt'], keys: ['escape'], effect: 'open the Force Quit window' },
  { modifiers: ['cmd', 'shift'], keys: ['backspace'], effect: 'empty the Trash' },
  { modifiers: ['cmd'], keys: ['q'], effect: 'quit the app' },
  { modifiers: ['ctrl'], keys: ['q'], effect: 'quit the app' },
  { modifiers: ['alt'], keys: ['f4'], effect: 'close the app' },
  { modifiers: ['win'], keys: ['l'], effect: 'lock the screen' },
  { modifiers: ['super'], keys: ['l'], effect: 'lock the screen' },
  { modifiers: ['ctrl', 'alt'], keys: ['delete'], effect: 'open the system security dialog' },
  { modifiers: ['ctrl', 'alt'], keys: ['backspace'], effect: 'end the session' },
  {
    modifiers: ['ctrl', 'alt'],
    keys: Array.from({ length: 12 }, (_, index) => `f${index + 1}`),
    effect: 'switch to another virtual terminal',
  },
  { modifiers: ['ctrl', 'shift'], keys: ['escape'], effect: 'open Task Manager' },
];

export const BLOCKED_KEY_COMBOS = DEFAULT_BLOCKED_KEY_COMBOS;

const MODIFIER_ORDER = ['cmd', 'ctrl', 'alt', 'shift', 'win', 'super'] as const;

const BLOCKED_COMBO_CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/gu;

export function normalizePlatform(platform?: string | null): NodeJS.Platform {
  const value = (platform ?? process.platform).trim().toLowerCase();
  if (value === 'darwin' || value === 'mac' || value === 'macos' || value === 'osx') {
    return 'darwin';
  }
  if (value === 'win32' || value === 'win' || value === 'windows') {
    return 'win32';
  }
  if (value === 'linux') {
    return 'linux';
  }
  return process.platform;
}

function isKnownPlatformName(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return (
    normalized === 'darwin' ||
    normalized === 'mac' ||
    normalized === 'macos' ||
    normalized === 'osx' ||
    normalized === 'win32' ||
    normalized === 'win' ||
    normalized === 'windows' ||
    normalized === 'linux'
  );
}

function platformKeyRules(platform?: string | null): PlatformKeyRules {
  const resolved = normalizePlatform(platform);
  if (resolved === 'darwin') {
    return MACOS_RULES;
  }
  return resolved === 'win32' ? WINDOWS_RULES : LINUX_RULES;
}

function splitKeySpec(spec: string): string[] {
  const trimmed = spec.replace(BLOCKED_COMBO_CONTROL_OR_FORMAT, '').trim();
  if (!trimmed) {
    return [];
  }
  if (trimmed === '+') {
    return ['+'];
  }
  const rawParts = trimmed.split('+').map((part) => part.trim());
  // A trailing "++" or "+ +" encodes a literal '+' key after the '+' chord separator.
  const parts =
    rawParts.length >= 3 && rawParts.at(-1) === '' && rawParts.at(-2) === ''
      ? [...rawParts.slice(0, -2), '+']
      : rawParts;
  return parts.filter((part) => part.length > 0);
}

function parseKeyComboTokens(input: ComputerKeyComboInput): string[] {
  if (Array.isArray(input)) {
    const tokens: string[] = [];
    for (const item of input) {
      if (typeof item !== 'string') {
        continue;
      }
      const trimmed = item.replace(BLOCKED_COMBO_CONTROL_OR_FORMAT, '').trim();
      if (!trimmed) {
        continue;
      }
      if (trimmed === '+') {
        tokens.push('+');
        continue;
      }
      if (trimmed.includes('+')) {
        tokens.push(...splitKeySpec(trimmed));
      } else {
        tokens.push(trimmed);
      }
    }
    return tokens;
  }
  return typeof input === 'string' ? splitKeySpec(input) : [];
}

function normalizeKeyPart(token: string, rules: PlatformKeyRules): { modifier?: string; key?: string } {
  const cleaned = token.replace(BLOCKED_COMBO_CONTROL_OR_FORMAT, '').trim();
  if (!cleaned) {
    return {};
  }
  const modifierKey = cleaned.toLowerCase().replace(/[\s_-]/g, '');
  const modifier = rules.modifierAliases[modifierKey];
  if (modifier) {
    return { modifier };
  }
  const normalizedKey = cleaned.toLowerCase();
  const aliased = rules.keyAliases[normalizedKey] ?? normalizedKey;
  const key = rules.canonicalKey ? rules.canonicalKey(aliased) : aliased;
  return { key };
}

function sortModifiers(modifiers: Iterable<string>): string[] {
  return Array.from(new Set(modifiers)).sort((a, b) => {
    const aIndex = MODIFIER_ORDER.indexOf(a as (typeof MODIFIER_ORDER)[number]);
    const bIndex = MODIFIER_ORDER.indexOf(b as (typeof MODIFIER_ORDER)[number]);
    const left = aIndex === -1 ? MODIFIER_ORDER.length : aIndex;
    const right = bIndex === -1 ? MODIFIER_ORDER.length : bIndex;
    return left === right ? a.localeCompare(b) : left - right;
  });
}

function normalizeComboPartsInternal(
  input: ComputerKeyComboInput,
  platform?: string | null,
): NormalizedKeyComboParts {
  const resolvedPlatform = normalizePlatform(platform);
  const rules = platformKeyRules(resolvedPlatform);
  const modifiers = new Set<string>();
  let key = '';
  for (const token of parseKeyComboTokens(input)) {
    const part = normalizeKeyPart(token, rules);
    if (part.modifier) {
      modifiers.add(part.modifier);
    } else if (part.key !== undefined) {
      key = part.key;
    }
  }
  const orderedModifiers = sortModifiers(modifiers);
  const canonical = [...orderedModifiers, ...(key ? [key] : [])].join('+');
  return {
    platform: resolvedPlatform,
    modifiers: orderedModifiers,
    key,
    canonical,
  };
}

/**
 * Returns the canonical modifier name when a key token is itself a modifier key
 * (e.g. `Cmd`, `Shift`, `Alt`, `Ctrl`), or null for a normal key.
 */
export function resolveComputerModifierKey(
  key: string,
  platform?: string | null,
): string | null {
  const parts = normalizeComboPartsInternal(key, platform);
  return parts.key === '' && parts.modifiers.length === 1 ? parts.modifiers[0] : null;
}

/** Normalizes a list of modifier tokens (from stream input `modifiers`) to canonical names. */
export function normalizeComputerModifiers(
  tokens: readonly string[] | undefined,
  platform?: string | null,
): string[] {
  const result = new Set<string>();
  for (const token of tokens ?? []) {
    if (typeof token !== 'string') continue;
    const parts = normalizeComboPartsInternal(token, platform);
    if (parts.key === '') {
      for (const modifier of parts.modifiers) {
        result.add(modifier);
      }
    }
  }
  return [...result];
}

/** Normalizes a key spec (string or token array) into a canonical `mod+key` string. */
export function normalizeKeyCombo(
  keyOrKeys: ComputerKeyComboInput,
  platform?: string | null,
): string {
  return normalizeComboPartsInternal(keyOrKeys, platform).canonical;
}

/** Normalizes a key spec and exposes its resolved platform, modifiers, and key. */
export function normalizeKeyComboParts(
  keyOrKeys: ComputerKeyComboInput,
  platform?: string | null,
): NormalizedKeyComboParts {
  return normalizeComboPartsInternal(keyOrKeys, platform);
}

export function findComputerBlockedKeyCombo(
  keyOrKeys: ComputerKeyComboInput,
  platform?: string | null,
): ComputerBlockedKeyCombo | null {
  const parts = normalizeComboPartsInternal(keyOrKeys, platform);
  if (!parts.key) {
    return null;
  }
  const rules = platformKeyRules(parts.platform);
  const inputModifiers = new Set(parts.modifiers);
  for (const blocked of DEFAULT_BLOCKED_KEY_COMBOS) {
    const blockedModifiers = new Set<string>();
    let matchesModifiers = true;
    for (const modifier of blocked.modifiers) {
      const normalized = normalizeKeyPart(modifier, rules);
      if (normalized.modifier) {
        blockedModifiers.add(normalized.modifier);
      } else if (normalized.key) {
        // Defensive: malformed spec; treat as non-matching modifier.
        matchesModifiers = false;
      }
    }
    if (!matchesModifiers) {
      continue;
    }
    const blockedKeys = blocked.keys.map((key) => normalizeKeyPart(key, rules).key);
    if (!blockedKeys.includes(parts.key)) {
      continue;
    }
    if (![...blockedModifiers].every((modifier) => inputModifiers.has(modifier))) {
      continue;
    }
    // Extra modifiers still match: Cmd+Alt+Shift+Q logs out just like Cmd+Shift+Q.
    return {
      modifiers: [...blocked.modifiers],
      keys: [...blocked.keys],
      effect: blocked.effect,
    };
  }
  return null;
}

export function isSystemShortcutBlocked(
  keyOrKeys: ComputerKeyComboInput,
  platform?: string | null,
): boolean {
  return findComputerBlockedKeyCombo(keyOrKeys, platform) !== null;
}

/**
 * Throws a `ComputerSafetyError` with code `system_shortcut_blocked` when the key combination
 * is a blocked system shortcut and `allowSystemShortcut` is not true.
 *
 * Flexible signatures:
 * - `assertComputerKeyComboAllowed(params, keyOrKeys, platform?)`
 * - `assertComputerKeyComboAllowed('Cmd+Q', platform?)`
 * - `assertComputerKeyComboAllowed({ allowSystemShortcut, key | keys }, platform?)`
 */
export function assertComputerKeyComboAllowed(
  paramsOrOptions: ComputerShortcutParams | ComputerKeyComboInput,
  keyOrKeys?: ComputerKeyComboInput | ComputerShortcutParams | string,
  platform?: string,
): void {
  let allowSystemShortcut = false;
  let comboInput: ComputerKeyComboInput | undefined;
  let resolvedPlatform: string | undefined = typeof platform === 'string' ? platform : undefined;

  if (typeof paramsOrOptions === 'string' || Array.isArray(paramsOrOptions)) {
    comboInput = paramsOrOptions as ComputerKeyComboInput;
    if (keyOrKeys && typeof keyOrKeys === 'object' && !Array.isArray(keyOrKeys)) {
      const options = keyOrKeys as ComputerShortcutParams;
      allowSystemShortcut = options.allowSystemShortcut === true;
      if (!resolvedPlatform && typeof options.platform === 'string') {
        resolvedPlatform = options.platform;
      }
    } else if (typeof keyOrKeys === 'string' && !resolvedPlatform) {
      resolvedPlatform = keyOrKeys;
    }
  } else {
    const options = paramsOrOptions as ComputerShortcutParams;
    allowSystemShortcut = options.allowSystemShortcut === true;
    if (!resolvedPlatform && typeof options.platform === 'string') {
      resolvedPlatform = options.platform;
    }
    if (typeof keyOrKeys === 'string' || Array.isArray(keyOrKeys)) {
      const isPlatformToken = typeof keyOrKeys === 'string' && isKnownPlatformName(keyOrKeys);
      const optionsHasCombo =
        options.combo !== undefined || options.keys !== undefined || options.key !== undefined;
      if (isPlatformToken && optionsHasCombo) {
        if (!resolvedPlatform) {
          resolvedPlatform = keyOrKeys as string;
        }
        comboInput =
          options.combo ??
          (options.keys as ComputerKeyComboInput | undefined) ??
          (options.key as string | undefined);
      } else {
        comboInput = keyOrKeys;
      }
    } else if (keyOrKeys && typeof keyOrKeys === 'object' && !Array.isArray(keyOrKeys)) {
      const second = keyOrKeys as ComputerShortcutParams;
      if (second.allowSystemShortcut === true) {
        allowSystemShortcut = true;
      }
      if (!resolvedPlatform && typeof second.platform === 'string') {
        resolvedPlatform = second.platform;
      }
      comboInput =
        options.combo ??
        (options.keys as ComputerKeyComboInput | undefined) ??
        (options.key as string | undefined);
    } else {
      comboInput =
        options.combo ??
        (options.keys as ComputerKeyComboInput | undefined) ??
        (options.key as string | undefined);
    }
  }

  if (allowSystemShortcut || comboInput === undefined) {
    return;
  }
  const blocked = findComputerBlockedKeyCombo(comboInput, resolvedPlatform);
  if (!blocked) {
    return;
  }
  const display = Array.isArray(comboInput) ? comboInput.join('+') : comboInput;
  throw new ComputerSafetyError(
    'system_shortcut_blocked',
    `'${display}' would ${blocked.effect}, so computer use refuses it unless the caller passes --allow-system-shortcut`,
    {
      details: {
        combo: display,
        effect: blocked.effect,
      },
    },
  );
}

// ─── Password redaction fallback ──────────────────────────────

export const REDACTED_VALUE = '[redacted]';

const PASSWORD_LIKE_KEYWORDS = [
  'password',
  'passwd',
  'passcode',
  'passphrase',
  'secure',
  'secret',
  'token',
  'verification code',
  'one-time code',
];

const ATTRIBUTE_VALUE_PATTERN =
  /(^|[\s(])((?:value|currentvalue|axvalue|securevalue|text)\s*=\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s)\]}]+)/gi;

function stripAttributeValues(text: string): string {
  return text.replace(ATTRIBUTE_VALUE_PATTERN, (_match, prefix: string, key: string) => `${prefix}${key}""`);
}

/** Returns true when field metadata (role/label/description) looks like a password/secret field. */
export function isPasswordLikeField(text: string): boolean {
  if (!text) {
    return false;
  }
  const haystack = stripAttributeValues(text).toLowerCase();
  return PASSWORD_LIKE_KEYWORDS.some((keyword) => haystack.includes(keyword));
}

function redactAttributeValues(line: string): string {
  return line.replace(
    ATTRIBUTE_VALUE_PATTERN,
    (_match, prefix: string, key: string, value: string) => {
      const quote = value.startsWith("'") ? "'" : '"';
      return `${prefix}${key}${quote}${REDACTED_VALUE}${quote}`;
    },
  );
}

/** Redacts attribute values on any password-like field lines; other lines are untouched. */
export function redactSensitiveText(text: string): string {
  if (!text) {
    return text;
  }
  return text
    .split('\n')
    .map((line) => (isPasswordLikeField(line) ? redactAttributeValues(line) : line))
    .join('\n');
}

const TREE_ELEMENT_LINE = /^(\t*)(\d+)(?= |$)/u;

/**
 * Redacts password/secure field values while preserving element indexes, indentation, and
 * every other line in the tree. Also handles multiline element blocks whose header is sensitive.
 */
export function redactComputerTreeText(treeText: string): string {
  if (!treeText) {
    return treeText;
  }
  let currentElementSensitive = false;
  return treeText
    .split('\n')
    .map((line) => {
      if (TREE_ELEMENT_LINE.test(line)) {
        currentElementSensitive = isPasswordLikeField(line);
      }
      const sensitive = currentElementSensitive || isPasswordLikeField(line);
      return sensitive ? redactAttributeValues(line) : line;
    })
    .join('\n');
}

export const redactSensitiveTreeText = redactComputerTreeText;
export const sanitizeComputerTreeText = redactComputerTreeText;
