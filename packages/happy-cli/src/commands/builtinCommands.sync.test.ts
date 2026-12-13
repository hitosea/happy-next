import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PREVIEW_HTML_COMMAND_MD } from './builtinCommands';

// Redirect homedir() so syncBuiltinCommands never touches the real ~/.claude.
const hoisted = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => hoisted.home || actual.tmpdir() };
});

describe('syncBuiltinCommands ownership', () => {
  let home: string;
  let savedConfigDir: string | undefined;

  const commandPath = () => join(home, '.claude', 'commands', 'preview-html.md');

  async function runSync(): Promise<void> {
    vi.resetModules();
    const mod = await import('./builtinCommands');
    mod.syncBuiltinCommands();
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'builtin-sync-'));
    hoisted.home = home;
    savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CONFIG_DIR;
    mkdirSync(join(home, '.claude'), { recursive: true });
  });

  afterEach(() => {
    if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    rmSync(home, { recursive: true, force: true });
  });

  it('writes the managed command with its ownership marker', async () => {
    await runSync();

    const written = readFileSync(commandPath(), 'utf8');
    expect(written).toBe(PREVIEW_HTML_COMMAND_MD);
    expect(written).toContain('<!-- happy-managed-asset: preview-html -->');
  });

  it('updates a marked preview-html command whose body is old', async () => {
    const old = PREVIEW_HTML_COMMAND_MD.replace('The user invoked /preview-html', 'The user invoked /old-preview');
    mkdirSync(join(home, '.claude', 'commands'), { recursive: true });
    writeFileSync(commandPath(), old, 'utf8');

    await runSync();

    expect(readFileSync(commandPath(), 'utf8')).toBe(PREVIEW_HTML_COMMAND_MD);
  });
});
