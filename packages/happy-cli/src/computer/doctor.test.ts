import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ComputerDoctorReportSchema, type ComputerHelperDiagnostic } from 'happy-wire';
import { generateComputerDoctorReport } from './doctor';
import type { ComputerProcessRunner } from './process';

const NOW = 1_700_000_000_000;

function healthyHelper(overrides: Partial<ComputerHelperDiagnostic> = {}): ComputerHelperDiagnostic {
  return {
    available: true,
    compiled: true,
    signed: true,
    path: '/tmp/happy-computer-macos',
    signatureStatus: 'Authority=Happy Computer Local Signing',
    ...overrides,
  };
}

const failRunner = (detail = 'runner failed'): ComputerProcessRunner =>
  vi.fn(async () => ({ code: 1, signal: null, timedOut: false, stdout: '', stderr: detail }));

describe('computer doctor', () => {
  const tempDirs: string[] = [];
  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('reports ok when macOS helper, accessibility, and screen recording are all granted', async () => {
    const report = await generateComputerDoctorReport({
      platform: 'darwin',
      platformVersion: '14.5',
      now: () => NOW,
      helper: healthyHelper(),
      accessibility: { status: 'granted' },
      screenRecording: { status: 'granted' },
      skipPermissionProbe: true,
    });
    expect(ComputerDoctorReportSchema.parse(report)).toEqual(report);
    expect(report.ok).toBe(true);
    expect(report.platform).toBe('darwin');
    expect(report.platformVersion).toBe('14.5');
    expect(report.accessibility).toEqual({ id: 'accessibility', status: 'granted' });
    expect(report.screenRecording.status).toBe('granted');
    expect(report.backgroundTransport).toMatchObject({
      available: true,
      mode: 'accessibility',
    });
    expect(report.backgroundTransport.supportedActions).toContain('click');
    expect(report.missing).toEqual([]);
    expect(report.recommendations).toEqual([]);
    expect(report.checkedAt).toBe(NOW);
  });

  it('reports missing permissions with repair recommendations on macOS', async () => {
    const report = await generateComputerDoctorReport({
      platform: 'darwin',
      now: () => NOW,
      helper: healthyHelper(),
      accessibility: { status: 'not-granted' },
      screenRecording: { status: 'not-granted' },
      skipPermissionProbe: true,
    });
    expect(report.ok).toBe(false);
    expect(report.missing).toEqual(
      expect.arrayContaining(['Accessibility permission', 'Screen Recording permission']),
    );
    expect(report.recommendations.join('\n')).toContain('System Settings');
    expect(report.recommendations.join('\n')).toContain('Happy Next Computer Use');
    expect(report.recommendations.join('\n')).toContain('happy computer permissions');
    expect(report.recommendations.join('\n')).not.toContain('run `happy computer doctor`');
    expect(report.backgroundTransport.available).toBe(false);
    expect(report.backgroundTransport.mode).toBe('none');
    expect(report.backgroundTransport.reason).toContain('Accessibility');
  });

  it('reports unavailable/unsigned/adhoc helper states', async () => {
    const missing = await generateComputerDoctorReport({
      platform: 'darwin',
      now: () => NOW,
      helper: { available: false, compiled: false, signed: false, path: null, reason: 'sources not found' },
      accessibility: { status: 'granted' },
      screenRecording: { status: 'granted' },
      skipPermissionProbe: true,
    });
    expect(missing.ok).toBe(false);
    expect(missing.missing).toContain('macOS helper binary');
    expect(missing.recommendations.join('\n')).toContain('native/computer-use-macos');
    expect(missing.backgroundTransport.available).toBe(false);

    const unsigned = await generateComputerDoctorReport({
      platform: 'darwin',
      now: () => NOW,
      helper: healthyHelper({ signed: false, signatureStatus: 'not signed' }),
      accessibility: { status: 'granted' },
      screenRecording: { status: 'granted' },
      skipPermissionProbe: true,
    });
    expect(unsigned.ok).toBe(false);
    expect(unsigned.missing).toContain('helper code signature');
    expect(unsigned.recommendations.join('\n')).toContain('codesign');

    const adhoc = await generateComputerDoctorReport({
      platform: 'darwin',
      now: () => NOW,
      helper: healthyHelper({
        signed: true,
        signatureStatus: 'Signature=adhoc',
        reason: 'fell back to ad-hoc signature',
      }),
      accessibility: { status: 'granted' },
      screenRecording: { status: 'granted' },
      skipPermissionProbe: true,
    });
    expect(adhoc.ok).toBe(true);
    expect(adhoc.recommendations.join('\n')).toMatch(/ad-hoc/i);
  });

  it('probes macOS permissions via the helper permission-status command', async () => {
    const runner: ComputerProcessRunner = vi.fn(async () => ({
      code: 0,
      signal: null,
      timedOut: false,
      stdout: JSON.stringify({ accessibility: 'granted', screenshots: 'not-granted' }),
      stderr: '',
    }));
    const report = await generateComputerDoctorReport({
      platform: 'darwin',
      now: () => NOW,
      helperPath: '/tmp/happy-computer-macos',
      helper: healthyHelper(),
      runner,
    });
    expect(runner).toHaveBeenCalledWith(
      expect.objectContaining({ program: '/tmp/happy-computer-macos', args: ['--permission-status'] }),
    );
    expect(report.accessibility.status).toBe('granted');
    expect(report.screenRecording.status).toBe('not-granted');
    expect(report.ok).toBe(false);
    expect(report.missing).toContain('Screen Recording permission');
  });

  it('reports Linux helper and dependency problems with apt repair guidance', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'happy-computer-doc-'));
    tempDirs.push(dir);
    const runtimePath = join(dir, 'runtime.py');
    await writeFile(runtimePath, '#!/usr/bin/env python3\n', 'utf8');
    const runner = failRunner("PyGObject unavailable in interpreter: /usr/bin/python3-venv: ModuleNotFoundError: No module named 'gi'");

    const report = await generateComputerDoctorReport({
      platform: 'linux',
      now: () => NOW,
      helper: {
        available: true,
        compiled: true,
        signed: false,
        path: runtimePath,
        signatureStatus: 'Python script (no code signature required)',
      },
      runner,
    });
    expect(report.ok).toBe(false);
    expect(report.missing).toContain('python3-gi / AT-SPI packages');
    expect(report.recommendations.join('\n')).toContain('apt install python3-gi');
    expect(report.backgroundTransport.available).toBe(false);
    expect(report.backgroundTransport.reason).toContain('python3-gi');
  });

  it('reports ok for a healthy Linux helper when dependencies are verified', async () => {
    const runner: ComputerProcessRunner = vi.fn(async () => ({
      code: 0,
      signal: null,
      timedOut: false,
      stdout: 'ok',
      stderr: '',
    }));
    const report = await generateComputerDoctorReport({
      platform: 'linux',
      now: () => NOW,
      helper: {
        available: true,
        compiled: true,
        signed: false,
        path: '/tmp/runtime.py',
        signatureStatus: 'Python script (no code signature required)',
      },
      runner,
    });
    expect(report.ok).toBe(true);
    expect(report.missing).toEqual([]);
    expect(report.accessibility.status).toBe('unsupported');
    expect(report.backgroundTransport).toMatchObject({
      available: true,
      mode: 'accessibility',
    });
  });

  it('reports missing Windows runtime helper', async () => {
    const report = await generateComputerDoctorReport({
      platform: 'win32',
      now: () => NOW,
      env: { HAPPY_COMPUTER_WINDOWS_RUNTIME: '/definitely/missing/runtime.ps1' },
      skipDependencyProbe: true,
    });
    expect(report.ok).toBe(false);
    expect(report.missing).toContain('Windows computer helper runtime');
    expect(report.recommendations.join('\n')).toContain('runtime.ps1');
    expect(report.helper.available).toBe(false);
  });

  it('supports explicit backgroundTransport overrides and reports unknown platforms', async () => {
    const override = await generateComputerDoctorReport({
      platform: 'linux',
      now: () => NOW,
      helper: {
        available: true,
        compiled: true,
        signed: false,
        path: null,
      },
      skipDependencyProbe: true,
      backgroundTransport: {
        available: false,
        mode: 'synthetic',
        supportedActions: ['click'],
        reason: 'wayland blocked',
      },
    });
    expect(override.backgroundTransport).toEqual({
      available: false,
      mode: 'synthetic',
      supportedActions: ['click'],
      reason: 'wayland blocked',
    });

    const unknown = await generateComputerDoctorReport({ platform: 'unknown', now: () => NOW });
    expect(unknown.ok).toBe(false);
    expect(unknown.platform).toBe('unknown');
    expect(unknown.missing.length).toBeGreaterThan(0);
  });
});
