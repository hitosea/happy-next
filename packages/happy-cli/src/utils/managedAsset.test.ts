import { describe, expect, it } from 'vitest';
import {
  MANAGED_ASSET_ADOPTION_CUTOFF_MS,
  isManagedAsset,
  managedAssetMarker,
  shouldWriteManagedAsset,
} from './managedAsset';

const name = 'orchestrator';
const current = `---\nname: orchestrator\n---\n${managedAssetMarker(name)}\n\nbody\n`;

describe('shouldWriteManagedAsset', () => {
  it('writes when the file is absent', () => {
    expect(shouldWriteManagedAsset(null, current, name)).toBe(true);
  });

  it('skips identical content', () => {
    expect(shouldWriteManagedAsset(current, current, name, 0)).toBe(false);
  });

  it('recognizes the marker in CRLF files', () => {
    expect(isManagedAsset(current.replace(/\n/g, '\r\n'), name)).toBe(true);
  });

  it('updates a marked file whose content changed, regardless of creation time', () => {
    const old = current.replace('body', 'old body');
    expect(isManagedAsset(old, name)).toBe(true);
    expect(shouldWriteManagedAsset(old, current, name, Date.now())).toBe(true);
  });

  it('adopts an unmarked file created before the fixed cutoff', () => {
    const old = '---\nname: orchestrator\n---\n\nold\n';
    expect(shouldWriteManagedAsset(
      old,
      current,
      name,
      MANAGED_ASSET_ADOPTION_CUTOFF_MS - 1,
    )).toBe(true);
  });

  it('keeps an unmarked file created at or after the fixed cutoff', () => {
    const user = '---\nname: orchestrator\n---\n\nmine\n';
    expect(shouldWriteManagedAsset(user, current, name, MANAGED_ASSET_ADOPTION_CUTOFF_MS)).toBe(false);
    expect(shouldWriteManagedAsset(user, current, name, MANAGED_ASSET_ADOPTION_CUTOFF_MS + 1)).toBe(false);
  });

  it('keeps an unmarked file when the creation time is unknown', () => {
    expect(shouldWriteManagedAsset('mine', current, name, undefined)).toBe(false);
  });
});
