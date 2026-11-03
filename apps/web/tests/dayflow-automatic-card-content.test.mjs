// Proposed location: apps/web/tests/dayflow-automatic-card-content.test.mjs.
// Sealed, pure regression: actual packaged fixture expressions -> actual normalizer -> actual formatter.
// No product bootstrap, database, provider, network, timers, or app imports are executed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as crypto from 'node:crypto';
import test from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = fileURLToPath(new URL('../../../', import.meta.url));
const directory = path.join(root, 'apps/api_server/src/integrations/dayflow');
const cache = new Map();

function loadPureDayflowModule(name) {
  assert.ok(['normalize', 'redact', 'plan'].includes(name), 'closed source module list');
  if (cache.has(name)) return cache.get(name);
  const filename = path.join(directory, `${name}.ts`);
  const source = readFileSync(filename, 'utf8');
  const output = ts.transpileModule(source, {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  const context = vm.createContext({ module, exports: module.exports, require(specifier) {
    if (specifier === 'node:crypto') return crypto;
    if (name === 'normalize' && specifier === './redact') return loadPureDayflowModule('redact');
    throw new Error(`Unreviewed pure Dayflow import: ${specifier}`);
  } });
  new vm.Script(output, { filename }).runInContext(context);
  cache.set(name, module.exports);
  return module.exports;
}

function actualPackagedCard() {
  const filename = path.join(root, 'apps/web/tests/packaged/packaged-w7-dayflow-automatic-import.spec.ts');
  const source = readFileSync(filename, 'utf8');
  const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  const callbacks = [];
  const visit = node => {
    if (ts.isFunctionExpression(node) && node.name?.text === 'testAutomaticDayflowReceivers') callbacks.push(node);
    ts.forEachChild(node, visit);
  };
  visit(ast);
  assert.equal(callbacks.length, 1, 'actual packaged callback must be present exactly once');
  const names = ['nonce', 'queryMarker', 'cardTitle', 'canary', 'cardSummary'];
  const expressions = new Map();
  for (const statement of callbacks[0].body.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || !names.includes(declaration.name.text)) continue;
      assert.ok(declaration.initializer, 'actual fixture declaration requires an initializer');
      assert.ok(!expressions.has(declaration.name.text), 'actual fixture declaration must be unique');
      expressions.set(declaration.name.text, declaration.initializer.getText(ast));
    }
  }
  assert.equal(expressions.size, names.length, 'closed fixture declaration list must be complete');
  const program = names.map(name => `const ${name} = ${expressions.get(name)};`).join('\n')
    + '\n({ cardTitle, cardSummary, canary });';
  return new vm.Script(program, { filename: 'actual-packaged-card-expressions' }).runInNewContext({
    randomUUID: () => '11111111-2222-4333-8444-555555555555',
  });
}

function normalizeAndRender(title, summary) {
  const { normalizeDayflowV260Timeline } = loadPureDayflowModule('normalize');
  const { contentFor } = loadPureDayflowModule('plan');
  const observations = normalizeDayflowV260Timeline({
    schema_version: 1, date: '2026-10-01', time_zone: 'UTC', day_boundary_hour: 4,
    cards: [{ record_id: 1, start: '2026-10-01T12:00:00Z', end: '2026-10-01T12:30:00Z', title, summary }],
  }, 'sealed-dayflow-fixture');
  assert.equal(observations.length, 1);
  return { observation: observations[0], content: contentFor(observations[0]) };
}

test('actual automatic-import fixture preserves exact title, summary and canary through canonical formatting', () => {
  // Regression caught: the packaged fixture expects a title that its nonempty summary omits.
  const card = actualPackagedCard();
  const { content } = normalizeAndRender(card.cardTitle, card.cardSummary);
  // Boolean-only failures do not print the generated fixture content.
  assert.equal(content.includes(card.cardTitle), true, 'canonical content must contain the exact smoke title');
  assert.equal(content.includes(card.cardSummary), true, 'canonical content must contain the exact summary');
  assert.equal(content.includes(card.canary), true, 'canonical content must contain the fixture canary');
});

test('a nonempty Dayflow summary takes precedence over a different title', () => {
  const { observation, content } = normalizeAndRender('Different title', 'Summary evidence');
  assert.equal(observation.summary === 'Summary evidence', true);
  assert.equal(content.includes('Summary evidence'), true);
  assert.equal(content.includes('Different title'), false);
});

test('an empty Dayflow summary uses the title fallback', () => {
  const { observation, content } = normalizeAndRender('Fallback title', '');
  assert.equal(observation.summary === 'Fallback title', true);
  assert.equal(content.includes('Fallback title'), true);
});
