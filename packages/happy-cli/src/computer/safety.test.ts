import { afterEach, describe, expect, it } from 'vitest';
import {
  ComputerSafetyError,
  DEFAULT_BLOCKED_APPS,
  DEFAULT_BLOCKED_KEY_COMBOS,
  assertComputerAppAllowed,
  assertComputerKeyComboAllowed,
  findComputerBlockedKeyCombo,
  getBlockedApps,
  isBlockedApp,
  isPasswordLikeField,
  isSensitiveApp,
  isSystemShortcutBlocked,
  normalizeKeyCombo,
  normalizeKeyComboParts,
  parseBlockedApps,
  redactComputerTreeText,
  redactSensitiveText,
  redactSensitiveTreeText,
  sanitizeComputerTreeText,
} from './safety';

const ORIGINAL_BLOCKED_APPS_ENV = process.env.HAPPY_COMPUTER_BLOCKED_APPS;

afterEach(() => {
  if (ORIGINAL_BLOCKED_APPS_ENV === undefined) {
    delete process.env.HAPPY_COMPUTER_BLOCKED_APPS;
  } else {
    process.env.HAPPY_COMPUTER_BLOCKED_APPS = ORIGINAL_BLOCKED_APPS_ENV;
  }
});

describe('blocked sensitive apps', () => {
  it('includes the default password managers and keychain apps', () => {
    const expected = [
      '1Password',
      'Keychain Access',
      'Bitwarden',
      'KeePassXC',
      'LastPass',
      'Dashlane',
      'Enpass',
      'NordPass',
      'Proton Pass',
      'Login',
      'Passwords',
    ];
    for (const name of expected) {
      expect(DEFAULT_BLOCKED_APPS).toContain(name);
    }
    expect(DEFAULT_BLOCKED_APPS).toContain('com.1password.1password');
    expect(DEFAULT_BLOCKED_APPS).toContain('com.apple.keychainaccess');
    expect(DEFAULT_BLOCKED_APPS).toContain('com.bitwarden.desktop');
    expect(DEFAULT_BLOCKED_APPS).toContain('org.keepassxc.keepassxc');
    expect(DEFAULT_BLOCKED_APPS).toContain('com.apple.Passwords');
  });

  it('matches blocked app names case-insensitively', () => {
    expect(isBlockedApp('1Password')).toBe(true);
    expect(isBlockedApp('1password')).toBe(true);
    expect(isBlockedApp('KEYCHAIN ACCESS')).toBe(true);
    expect(isBlockedApp('Bitwarden')).toBe(true);
    expect(isBlockedApp('KeePassXC')).toBe(true);
    expect(isBlockedApp('LastPass')).toBe(true);
    expect(isBlockedApp('Dashlane')).toBe(true);
    expect(isBlockedApp('Enpass')).toBe(true);
    expect(isBlockedApp('NordPass')).toBe(true);
    expect(isBlockedApp('Proton Pass')).toBe(true);
    expect(isBlockedApp('Passwords')).toBe(true);
    expect(isBlockedApp('Login')).toBe(true);
    expect(isBlockedApp('1Password 8')).toBe(true);
  });

  it('matches blocked bundle IDs', () => {
    expect(isBlockedApp('com.1password.1password')).toBe(true);
    expect(isBlockedApp('com.apple.keychainaccess')).toBe(true);
    expect(isBlockedApp('com.bitwarden.desktop')).toBe(true);
    expect(isBlockedApp('org.keepassxc.keepassxc')).toBe(true);
    expect(isBlockedApp('com.apple.Passwords')).toBe(true);
  });

  it('matches app info by name or bundle ID even when the selector is pid-based', () => {
    expect(
      isBlockedApp('pid:4242', {
        name: '1Password',
        bundleId: 'com.1password.1password',
        pid: 4242,
      }),
    ).toBe(true);
    expect(
      isBlockedApp('pid:4242', {
        name: 'Notes',
        bundleId: 'com.apple.Notes',
        pid: 4242,
      }),
    ).toBe(false);
    expect(isBlockedApp('Some Selector', { name: 'Bitwarden', pid: 9 })).toBe(true);
    expect(isBlockedApp('Some Selector', { bundleId: 'org.keepassxc.keepassxc', pid: 9 })).toBe(
      true,
    );
  });

  it('allows non-sensitive apps', () => {
    expect(isBlockedApp('Notes')).toBe(false);
    expect(isBlockedApp('com.apple.Notes')).toBe(false);
    expect(isBlockedApp('Safari')).toBe(false);
    expect(isBlockedApp('pid:100', { name: 'Safari', bundleId: 'com.apple.Safari', pid: 100 })).toBe(
      false,
    );
    expect(isSensitiveApp('Notes')).toBe(false);
  });

  it('isSensitiveApp mirrors isBlockedApp', () => {
    expect(isSensitiveApp('1Password')).toBe(true);
    expect(isSensitiveApp('com.bitwarden.desktop')).toBe(true);
  });

  it('parses comma- and newline-separated env entries', () => {
    expect(parseBlockedApps('MyVault, Other Vault\ncom.example.vault, , pid:77')).toEqual([
      'MyVault',
      'Other Vault',
      'com.example.vault',
      'pid:77',
    ]);
    expect(parseBlockedApps({ HAPPY_COMPUTER_BLOCKED_APPS: 'A\nB' })).toEqual(['A', 'B']);
    expect(parseBlockedApps({})).toEqual([]);
    expect(parseBlockedApps('')).toEqual([]);
    // Deduplicates entries.
    expect(parseBlockedApps('MyVault, myvault')).toEqual(['MyVault']);
  });

  it('extends the blocked list with HAPPY_COMPUTER_BLOCKED_APPS', () => {
    const env = {
      HAPPY_COMPUTER_BLOCKED_APPS: 'MyVault, com.example.vault\n  pid:4242 ',
    };
    expect(isBlockedApp('MyVault', env)).toBe(true);
    expect(isBlockedApp('com.example.vault', env)).toBe(true);
    expect(isBlockedApp('pid:4242', env)).toBe(true);
    expect(isBlockedApp('pid:4242', { name: 'Anything', pid: 4242 }, env)).toBe(true);
    expect(isBlockedApp('pid:9999', env)).toBe(false);
    expect(isBlockedApp('Notes', env)).toBe(false);
    // Defaults still apply alongside env extensions.
    expect(isBlockedApp('1Password', env)).toBe(true);
  });

  it('reads HAPPY_COMPUTER_BLOCKED_APPS from process.env when env is omitted', () => {
    process.env.HAPPY_COMPUTER_BLOCKED_APPS = 'EnvVault\ncom.example.envvault';
    expect(getBlockedApps()).toEqual(expect.arrayContaining(['EnvVault', 'com.example.envvault']));
    expect(isBlockedApp('EnvVault')).toBe(true);
    expect(isBlockedApp('com.example.envvault')).toBe(true);
    expect(getBlockedApps().length).toBe(getBlockedApps({}).length + 2);
  });

  it('getBlockedApps returns defaults plus deduped env entries', () => {
    const apps = getBlockedApps({ HAPPY_COMPUTER_BLOCKED_APPS: '1Password, Extra App' });
    expect(apps).toContain('Extra App');
    expect(apps.filter((entry) => entry === '1Password')).toHaveLength(1);
  });

  it('assertComputerAppAllowed throws ComputerSafetyError with code app_blocked', () => {
    expect(() => assertComputerAppAllowed('Notes')).not.toThrow();
    expect(() => assertComputerAppAllowed('1Password')).toThrowError(ComputerSafetyError);
    try {
      assertComputerAppAllowed('1Password', { HAPPY_COMPUTER_BLOCKED_APPS: '' });
      expect.unreachable('expected assertComputerAppAllowed to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ComputerSafetyError);
      const safetyError = error as ComputerSafetyError;
      expect(safetyError.name).toBe('ComputerSafetyError');
      expect(safetyError.code).toBe('app_blocked');
      expect(safetyError.message).toContain('1Password');
    }
    try {
      assertComputerAppAllowed({ name: 'Bitwarden', bundleId: 'com.bitwarden.desktop', pid: 5 });
      expect.unreachable('expected assertComputerAppAllowed to throw');
    } catch (error) {
      expect((error as ComputerSafetyError).code).toBe('app_blocked');
      expect((error as Error).message).toContain('Bitwarden');
    }
  });

  it('assertComputerAppAllowed honors env extensions', () => {
    const env = { HAPPY_COMPUTER_BLOCKED_APPS: 'MyVault' };
    expect(() => assertComputerAppAllowed('MyVault', env)).toThrowError(
      /blocked sensitive app/i,
    );
    expect(() => assertComputerAppAllowed('Notes', env)).not.toThrow();
  });
});

describe('blocked system shortcuts', () => {
  it('blocks the default dangerous shortcut list on relevant platforms', () => {
    const cases: Array<[string, string]> = [
      ['Cmd+Q', 'darwin'],
      ['Ctrl+Q', 'linux'],
      ['Cmd+Ctrl+Q', 'darwin'],
      ['Cmd+Opt+Esc', 'darwin'],
      ['Alt+F4', 'win32'],
      ['Alt+F4', 'linux'],
      ['Cmd+Shift+Q', 'darwin'],
      ['Cmd+Shift+Backspace', 'darwin'],
      ['Win+L', 'win32'],
      ['Ctrl+Alt+Delete', 'linux'],
      ['Ctrl+Alt+Backspace', 'linux'],
      ['Super+L', 'linux'],
      ['Ctrl+Shift+Esc', 'win32'],
    ];
    for (const [combo, platform] of cases) {
      expect(isSystemShortcutBlocked(combo, platform), `${combo} on ${platform}`).toBe(true);
    }
    for (let index = 1; index <= 12; index += 1) {
      expect(isSystemShortcutBlocked(`Ctrl+Alt+F${index}`, 'linux')).toBe(true);
      expect(isSystemShortcutBlocked(['Ctrl', 'Alt', `F${index}`], 'linux')).toBe(true);
    }
  });

  it('blocks the default list in token-array form too', () => {
    expect(isSystemShortcutBlocked(['Cmd', 'Q'], 'darwin')).toBe(true);
    expect(isSystemShortcutBlocked(['CmdOrCtrl', 'Q'], 'darwin')).toBe(true);
    expect(isSystemShortcutBlocked(['CmdOrCtrl', 'Q'], 'win32')).toBe(true);
    expect(isSystemShortcutBlocked(['CmdOrCtrl', 'Q'], 'linux')).toBe(true);
    expect(isSystemShortcutBlocked(['Cmd', 'Shift', 'Q'], 'darwin')).toBe(true);
    expect(isSystemShortcutBlocked(['Ctrl', 'Alt', 'Delete'], 'linux')).toBe(true);
  });

  it('blocks combos with extra modifiers', () => {
    expect(isSystemShortcutBlocked('Cmd+Alt+Shift+Q', 'darwin')).toBe(true);
    expect(isSystemShortcutBlocked('Ctrl+Shift+Alt+F5', 'linux')).toBe(true);
  });

  it('allows ordinary app shortcuts', () => {
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      expect(isSystemShortcutBlocked('CmdOrCtrl+Shift+P', platform)).toBe(false);
      expect(isSystemShortcutBlocked('CmdOrCtrl+C', platform)).toBe(false);
      expect(isSystemShortcutBlocked('CmdOrCtrl+V', platform)).toBe(false);
      expect(isSystemShortcutBlocked('Shift+Tab', platform)).toBe(false);
      expect(isSystemShortcutBlocked('Escape', platform)).toBe(false);
    }
    expect(isSystemShortcutBlocked('Option+Esc', 'darwin')).toBe(false);
    expect(findComputerBlockedKeyCombo('CmdOrCtrl+Shift+P', 'darwin')).toBeNull();
  });

  it('resolves CmdOrCtrl to cmd on darwin and ctrl on win32/linux', () => {
    expect(normalizeKeyCombo('CmdOrCtrl+Q', 'darwin')).toBe('cmd+q');
    expect(normalizeKeyCombo('CmdOrCtrl+Q', 'win32')).toBe('ctrl+q');
    expect(normalizeKeyCombo('CmdOrCtrl+Q', 'linux')).toBe('ctrl+q');
    expect(normalizeKeyCombo(['CmdOrCtrl', 'Shift', 'P'], 'darwin')).toBe('cmd+shift+p');
    expect(normalizeKeyCombo(['CmdOrCtrl', 'Shift', 'P'], 'win32')).toBe('ctrl+shift+p');
    expect(normalizeKeyCombo(['CmdOrCtrl', 'Shift', 'P'], 'linux')).toBe('ctrl+shift+p');
  });

  it('resolves meta/super/win/cmd aliases per platform', () => {
    expect(normalizeKeyCombo('Meta+Q', 'darwin')).toBe('cmd+q');
    expect(normalizeKeyCombo('Meta+Q', 'win32')).toBe('win+q');
    expect(normalizeKeyCombo('Meta+Q', 'linux')).toBe('alt+q');

    expect(normalizeKeyCombo('Super+L', 'linux')).toBe('super+l');
    expect(normalizeKeyCombo('Super+L', 'win32')).toBe('win+l');
    expect(normalizeKeyCombo('Super+L', 'darwin')).toBe('cmd+l');

    expect(normalizeKeyCombo('Win+L', 'win32')).toBe('win+l');
    expect(normalizeKeyCombo('Cmd+Q', 'darwin')).toBe('cmd+q');
    expect(normalizeKeyCombo('Command+Shift+Q', 'darwin')).toBe('cmd+shift+q');

    expect(isSystemShortcutBlocked('Meta+Q', 'darwin')).toBe(true);
    expect(isSystemShortcutBlocked('Meta+Q', 'linux')).toBe(false);
    expect(isSystemShortcutBlocked('Super+L', 'linux')).toBe(true);
    expect(isSystemShortcutBlocked('Super+L', 'win32')).toBe(true);
    expect(isSystemShortcutBlocked('Win+L', 'win32')).toBe(true);
  });

  it('normalizes platform aliases and exposes normalized parts', () => {
    expect(normalizeKeyCombo('Cmd+Q', 'macos')).toBe('cmd+q');
    expect(normalizeKeyCombo('Ctrl+Shift+Esc', 'windows')).toBe('ctrl+shift+escape');
    expect(normalizeKeyCombo('Cmd+Opt+Esc', 'darwin')).toBe('cmd+alt+escape');
    expect(normalizeKeyComboParts(['CmdOrCtrl', 'Shift', 'P'], 'darwin')).toEqual({
      platform: 'darwin',
      modifiers: ['cmd', 'shift'],
      key: 'p',
      canonical: 'cmd+shift+p',
    });
  });

  it('returns the matched blocked rule with its effect', () => {
    const matched = findComputerBlockedKeyCombo('Cmd+Q', 'darwin');
    expect(matched).not.toBeNull();
    expect(matched?.effect).toContain('quit');
    expect(matched?.keys).toContain('q');
    expect(DEFAULT_BLOCKED_KEY_COMBOS.length).toBeGreaterThan(0);
  });

  it('assertComputerKeyComboAllowed throws system_shortcut_blocked with the CLI hint', () => {
    expect(() => assertComputerKeyComboAllowed({}, 'Cmd+Q', 'darwin')).toThrowError(
      ComputerSafetyError,
    );
    try {
      assertComputerKeyComboAllowed({ allowSystemShortcut: false }, 'Cmd+Q', 'darwin');
      expect.unreachable('expected blocked shortcut to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ComputerSafetyError);
      const safetyError = error as ComputerSafetyError;
      expect(safetyError.name).toBe('ComputerSafetyError');
      expect(safetyError.code).toBe('system_shortcut_blocked');
      expect(safetyError.message).toContain('--allow-system-shortcut');
      expect(safetyError.message).toContain('Cmd+Q');
    }
    expect(() => assertComputerKeyComboAllowed({}, ['CmdOrCtrl', 'Q'], 'linux')).toThrowError(
      /--allow-system-shortcut/,
    );
  });

  it('assertComputerKeyComboAllowed allows ordinary shortcuts', () => {
    expect(() =>
      assertComputerKeyComboAllowed({}, 'CmdOrCtrl+Shift+P', 'darwin'),
    ).not.toThrow();
    expect(() => assertComputerKeyComboAllowed({}, ['Cmd', 'C'], 'darwin')).not.toThrow();
    expect(() => assertComputerKeyComboAllowed('Shift+Tab', 'linux')).not.toThrow();
  });

  it('assertComputerKeyComboAllowed honors allowSystemShortcut', () => {
    expect(() =>
      assertComputerKeyComboAllowed({ allowSystemShortcut: true }, 'Cmd+Q', 'darwin'),
    ).not.toThrow();
    expect(() =>
      assertComputerKeyComboAllowed({ allowSystemShortcut: true }, ['Cmd', 'Q'], 'darwin'),
    ).not.toThrow();
    expect(() =>
      assertComputerKeyComboAllowed(
        { keys: ['Cmd', 'Q'], allowSystemShortcut: true },
        'darwin',
      ),
    ).not.toThrow();
    expect(() =>
      assertComputerKeyComboAllowed(
        { key: 'Cmd+Q', allowSystemShortcut: true },
        'darwin',
      ),
    ).not.toThrow();
  });

  it('assertComputerKeyComboAllowed accepts params with key/keys', () => {
    expect(() =>
      assertComputerKeyComboAllowed({ keys: ['Cmd', 'Q'], allowSystemShortcut: false }, 'darwin'),
    ).toThrowError(ComputerSafetyError);
    expect(() =>
      assertComputerKeyComboAllowed({ key: 'Cmd+Q', allowSystemShortcut: false }, 'darwin'),
    ).toThrowError(ComputerSafetyError);
    expect(() => assertComputerKeyComboAllowed({ key: 'Cmd+Shift+P' }, 'darwin')).not.toThrow();
  });
});

describe('password redaction', () => {
  it('redacts the value of a password field line and preserves structure', () => {
    expect(redactSensitiveText('TextField "Password" value="hunter2"')).toBe(
      'TextField "Password" value="[redacted]"',
    );
    expect(redactSensitiveText('\t2 TextField "Password" value="hunter2" (disabled)')).toBe(
      '\t2 TextField "Password" value="[redacted]" (disabled)',
    );
  });

  it('redacts secure/passcode/passphrase/secret/token field values', () => {
    const cases = [
      ['1 SecureTextField "Password" value="hunter2"', 'value="[redacted]"'],
      ['1 TextField "Passcode" value="1234"', 'value="[redacted]"'],
      ['1 TextField "Passphrase" value="correct horse"', 'value="[redacted]"'],
      ['1 TextField "Secret" value="shh"', 'value="[redacted]"'],
      ['1 TextField "API Token" value="tok-123"', 'value="[redacted]"'],
      ['1 TextField "Password" currentValue="hunter2"', 'currentValue="[redacted]"'],
      ['1 TextField "Password" text="hunter2"', 'text="[redacted]"'],
    ] as const;
    for (const [input, expectedFragment] of cases) {
      const output = redactSensitiveText(input);
      expect(output).not.toContain('hunter2');
      expect(output).not.toContain('1234');
      expect(output).not.toContain('correct horse');
      expect(output).toContain(expectedFragment);
    }
  });

  it('redacts escaped quotes and unquoted attribute values', () => {
    expect(redactSensitiveText('1 TextField "Password" value="hun\\"ter2"')).toBe(
      '1 TextField "Password" value="[redacted]"',
    );
    expect(redactSensitiveText('1 TextField "Password" value=hunter2')).toBe(
      '1 TextField "Password" value="[redacted]"',
    );
    expect(redactSensitiveText("1 TextField 'Passcode' value='1234'")).toBe(
      "1 TextField 'Passcode' value='[redacted]'",
    );
  });

  it('leaves non-sensitive lines unchanged', () => {
    const lines = [
      'App "Notes"',
      '0 Window "Notes"',
      '\t1 TextField "Email" value="user@example.com"',
      '\t2 Button "Submit"',
      '\t3 TextField "Search" value="password tips"',
      '',
      'footer',
    ];
    const text = lines.join('\n');
    expect(redactSensitiveText(text)).toBe(text);
    expect(redactComputerTreeText(text)).toBe(text);
  });

  it('is idempotent', () => {
    const once = redactSensitiveText('1 TextField "Password" value="hunter2"');
    expect(redactSensitiveText(once)).toBe(once);
    expect(once).toBe('1 TextField "Password" value="[redacted]"');
  });

  it('redacts secure values across a multiline element block', () => {
    const tree = [
      'App "Vault"',
      '0 Window "Vault"',
      '\t1 TextField "Password"',
      '  value="hunter2"',
      '\t2 Button "Unlock"',
      '',
      'footer',
    ].join('\n');
    const redacted = redactComputerTreeText(tree);
    expect(redacted).toContain('  value="[redacted]"');
    expect(redacted).not.toContain('hunter2');
    // Indexes, indentation, and unrelated lines are preserved.
    expect(redacted).toContain('0 Window "Vault"');
    expect(redacted).toContain('\t1 TextField "Password"');
    expect(redacted).toContain('\t2 Button "Unlock"');
    expect(redacted).toContain('footer');
    expect(redacted.split('\n')).toHaveLength(tree.split('\n').length);
  });

  it('does not leak password values through diff-removed/added lines', () => {
    const output = redactComputerTreeText(
      [
        '~ \t1 TextField "Password" value="hunter2"',
        '- 2',
        '\t3 TextField "Email" value="user@example.com"',
      ].join('\n'),
    );
    expect(output).not.toContain('hunter2');
    expect(output).toContain('~ \t1 TextField "Password" value="[redacted]"');
    expect(output).toContain('\t3 TextField "Email" value="user@example.com"');
  });

  it('exposes alias helpers', () => {
    const input = '1 TextField "Password" value="hunter2"';
    expect(redactSensitiveTreeText(input)).toBe(redactComputerTreeText(input));
    expect(sanitizeComputerTreeText(input)).toBe(redactComputerTreeText(input));
  });

  it('detects password-like fields via isPasswordLikeField', () => {
    expect(isPasswordLikeField('TextField "Password" value="hunter2"')).toBe(true);
    expect(isPasswordLikeField('SecureTextField')).toBe(true);
    expect(isPasswordLikeField('TextField "Passcode"')).toBe(true);
    expect(isPasswordLikeField('TextField "Passphrase"')).toBe(true);
    expect(isPasswordLikeField('TextField "Secret"')).toBe(true);
    expect(isPasswordLikeField('TextField "API Token"')).toBe(true);
    expect(isPasswordLikeField('TextField "Email" value="password tips"')).toBe(false);
    expect(isPasswordLikeField('Button "Submit"')).toBe(false);
    expect(isPasswordLikeField('')).toBe(false);
  });
});
