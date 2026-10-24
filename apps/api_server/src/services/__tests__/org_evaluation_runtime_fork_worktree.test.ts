import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const { execFileSyncMock } = vi.hoisted(() => ({ execFileSyncMock: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal()),
  execFileSync: execFileSyncMock,
}));

import { assertEvaluationLiveArtifactFreshness } from '../org_evaluation_runtime';

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

describe('org evaluation live artifact fork worktree binding', () => {
  it('rejects a clean-HEAD identity when the current fork worktree is dirty', () => {
    // Bug: a binary built from clean HEAD could be accepted after an uncommitted fork source edit.
    const root = mkdtempSync('/private/tmp/rhythm-eval-fork-worktree-');
    const sourceRoot = join(root, 'src', 'services');
    const artifactRoot = join(root, 'dist', 'services');
    const identityPath = join(root, 'dist', 'org-evaluation-live-build-identity.json');
    const engineBinary = join(root, 'opencode');
    const sourceRevision = 'a'.repeat(40);
    const forkSourceTree = 'b'.repeat(40);
    try {
      const sources = new Map([
        ['services/org_evaluation_runtime.ts', 'export const runtime = true;'],
        ['services/org_evaluation_worker_entry.ts', 'export const workerEntry = true;'],
      ]);
      const artifacts = new Map([
        ['services/org_evaluation_runtime.js', 'exports.runtime = true;'],
        ['services/org_evaluation_worker_entry.js', 'exports.workerEntry = true;'],
      ]);
      for (const [path, content] of sources) {
        const file = join(root, 'src', path);
        mkdirSync(join(file, '..'), { recursive: true });
        writeFileSync(file, content);
      }
      for (const [path, content] of artifacts) {
        const file = join(root, 'dist', path);
        mkdirSync(join(file, '..'), { recursive: true });
        writeFileSync(file, content);
      }
      writeFileSync(engineBinary, 'reviewed fork binary');
      chmodSync(engineBinary, 0o500);
      const entries = [...artifacts.keys()].sort((left, right) => left.localeCompare(right)).map((artifact) => {
        const source = artifact.replace(/\.js$/, '.ts');
        return { source, artifact, sourceSha256: sha256(sources.get(source)!),
          artifactSha256: sha256(artifacts.get(artifact)!) };
      });
      const identity = { schemaVersion: 1 as const, sourceRevision, entries, forkSourceTree,
        forkBinarySha256: sha256(readFileSync(engineBinary)) };
      writeFileSync(identityPath, JSON.stringify({ ...identity,
        contentDigest: sha256(JSON.stringify({ sourceRevision: identity.sourceRevision, entries: identity.entries,
          forkSourceTree: identity.forkSourceTree, forkBinarySha256: identity.forkBinarySha256 })) }));
      execFileSyncMock.mockImplementation((command: string, args: string[] = []) => {
        if (command === 'git' && args[0] === 'rev-parse') return `${forkSourceTree}\n`;
        if (command === 'git' && args[0] === 'status') return ' M apps/opencode_fork/packages/opencode/src/tool/skill.ts\n';
        if (command === engineBinary && args[0] === '--version') {
          return `0.0.0-rhythm-${sourceRevision}-${forkSourceTree}\n`;
        }
        throw new Error(`Unexpected child process invocation: ${command} ${args.join(' ')}`);
      });

      expect(() => assertEvaluationLiveArtifactFreshness({ sourceRoot, artifactRoot,
        identityPath, engineBinary, sourceRevision })).toThrow('Live evaluation fork source has uncommitted changes');
    } finally {
      execFileSyncMock.mockReset();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
