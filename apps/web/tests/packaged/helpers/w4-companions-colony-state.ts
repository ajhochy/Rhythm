// Owned-only readers/writers of the Colony state through the actual pinned scene's preload (never the file).
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Page } from '@playwright/test';

export type ColonyState = Record<string, unknown> & {
  updatedAt: number; archived: string[]; viewedAt: Record<string, number>; projectOverrides: Record<string, string>;
};

/** state.read, following the chunked download when the state exceeds one frame. */
export async function readSceneState(scene: Page): Promise<ColonyState> {
  return scene.evaluate(async () => {
    const colony = (window as any).colonyEmbedded;
    const first = await colony.request('state.read', {});
    if (!first?.transferId) return first;
    const parts: string[] = [];
    for (let offset: number | null = 0; offset !== null;) {
      const chunk: { data: string; nextOffset: number | null } = await colony.request('state.readChunk', { transferId: first.transferId, offset });
      parts.push(chunk.data);
      offset = chunk.nextOffset;
    }
    const bytes = Uint8Array.from(parts.map(part => atob(part)).join(''), char => char.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  });
}

/**
 * Save `state` against `baseUpdatedAt` with the chunked transfer (a whole state can exceed the 64 KiB
 * control frame). Resolves the saved updatedAt, or the scene's tagged error message.
 */
export async function writeSceneState(scene: Page, state: Record<string, unknown>, baseUpdatedAt: number): Promise<{ updatedAt: number } | { error: string }> {
  const data = Buffer.from(JSON.stringify(state));
  const chunks: string[] = [];
  for (let offset = 0; offset < data.length; offset += 512 * 1024) chunks.push(data.subarray(offset, offset + 512 * 1024).toString('base64'));
  return scene.evaluate(async ({ chunks, totalBytes, sha256, baseUpdatedAt }) => {
    const colony = (window as any).colonyEmbedded;
    try {
      const { transferId } = await colony.request('state.begin', { baseUpdatedAt, totalBytes, sha256 });
      for (const [index, chunk] of chunks.entries()) await colony.request('state.chunk', { transferId, index, data: chunk });
      const saved = await colony.request('state.commit', { transferId });
      return { updatedAt: saved.updatedAt as number };
    } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
  }, { chunks, totalBytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), baseUpdatedAt });
}

/** Remove only nonce-owned keys from the live state, retrying when the scene itself saved in between. */
export async function removeOwnedStateKeys(scene: Page, owned: { archived?: string[]; viewedAt?: string[]; projectOverrides?: string[] }) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const state = await readSceneState(scene);
    const next: ColonyState = { ...state, archived: state.archived.filter(id => !owned.archived?.includes(id)) };
    for (const field of ['viewedAt', 'projectOverrides', 'archivedAt'] as const) {
      const keys = field === 'archivedAt' ? owned.archived : owned[field];
      if (!keys?.length || !state[field] || typeof state[field] !== 'object') continue;
      next[field] = Object.fromEntries(Object.entries(state[field] as Record<string, unknown>).filter(([key]) => !keys.includes(key))) as never;
    }
    const result = await writeSceneState(scene, next, state.updatedAt);
    if ('updatedAt' in result) return;
    if (!/\[colony:state_conflict\]/.test(result.error)) throw new Error(`Colony owned-state cleanup failed: ${result.error}`);
  }
  throw new Error('Colony owned-state cleanup kept conflicting');
}

/** Lines the packaged app logged after `offset` of the shared smoke log (the harness owns the path). */
export function appLogSince(offset: number) {
  const bytes = readFileSync(appLogPath());
  return bytes.subarray(bytes.length < offset ? 0 : offset).toString('utf8');
}

export function appLogPath() { return path.join(tmpdir(), 'rhythm-packaged-smoke.log'); }
export function appLogOffset() { return statSync(appLogPath()).size; }
