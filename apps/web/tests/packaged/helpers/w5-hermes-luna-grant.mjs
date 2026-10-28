#!/usr/bin/env node
// HERMES-01 / HERMES-04: mint the private run root and the explicit Hermes audience grant that
// packaged-ai-private-hermes-openai-luna.spec.ts requires (RHYTHM_HERMES_TURN_RUN_ROOT / _AUDIENCE_GRANT).
// Nothing else in the repo mints them, which is why that spec only ever registers its UNVERIFIED stub.
// The grant authorizes ONE paid Hermes turn with the loan's static Decisions key; running this is that decision.
// Reads only the fixture manifest and the app's public Hermes manifest; never opens the key source itself.
// Usage: eval "$(node w5-hermes-luna-grant.mjs --authorize-one-hermes-luna-turn <fixture manifest> <Rhythm.app>)"
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readQualificationFixture } from '../../../../../tools/testing/qualification_fixture.mjs';

const [flag, manifestPath, appPath] = process.argv.slice(2);
if (flag !== '--authorize-one-hermes-luna-turn' || !manifestPath || !appPath)
  throw new Error('usage: --authorize-one-hermes-luna-turn <fixture manifest.json> <Rhythm.app>');
const resources = join(appPath, 'Contents/Resources');
const revision = JSON.parse(readFileSync(join(resources, 'api_server/build-identity.json'), 'utf8')).sourceRevision;
const { manifest } = readQualificationFixture(manifestPath, revision); // also asserts the active model loan
const loan = manifest.syntheticActor?.modelLoan;
if (!loan?.decisionPath || !loan.decisionSha256) throw new Error('the fixture has no OpenAI Decisions model loan; prepare one first');
if (loan.stopAt - Date.now() < 240_000) throw new Error('less than four minutes of loan remain; prepare a fresh loan');
const hermesSourceRevision = JSON.parse(readFileSync(join(resources, 'hermes-desktop/manifest.json'), 'utf8')).sourceCommit;
const runRoot = mkdtempSync('/private/tmp/rhythm-hermes-turn-'); // 0700, canonical
const grantPath = join(runRoot, 'audience-grant.json');
writeFileSync(grantPath, JSON.stringify({
  schemaVersion: 1,
  purpose: 'one actual Hermes Luna chat turn using a static Decisions API key',
  audience: 'hermes-static-openai-api',
  fixtureManifestPath: manifestPath,
  fixtureManifestSha256: createHash('sha256').update(readFileSync(manifestPath)).digest('hex'),
  fixtureRoot: manifest.fixtureRoot,
  actorOwnerUserId: manifest.ownerUserId,
  rhythmSourceRevision: revision,
  rhythmProductRevision: revision,
  hermesSourceRevision,
  hermesHome: join(manifest.fixtureRoot, 'hermes-home'),
  provider: 'openai-api',
  model: 'gpt-6-luna',
  keySourcePath: loan.decisionPath,
  keySourceSha256: loan.decisionSha256,
  issuedAt: loan.issuedAt,
  stopAt: loan.stopAt,
  oneTurnMaximum: 1,
  screenshots: false,
  traces: false,
  video: false,
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
process.stdout.write([
  `export RHYTHM_HERMES_TURN_RUN_ROOT='${runRoot}'`,
  `export RHYTHM_HERMES_TURN_AUDIENCE_GRANT='${grantPath}'`,
  `export RHYTHM_QUALIFICATION_FIXTURE_MANIFEST='${manifestPath}'`,
  `export RHYTHM_FEATURE_EXPECTED_REVISION='${revision}'`,
].join('\n') + '\n');
